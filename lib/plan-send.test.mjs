import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  addSlot,
  applyDue,
  clearWaiting,
  disablePlan,
  enablePlan,
  emptyPlan,
  PLAN_GRACE_MS,
  removeWaiting,
  settleOnResume,
  updateSlot,
} from "./plan-send.ts";

const NOW = Date.parse("2026-12-17T03:00:00.000Z");

function waiting(id, at, text = "看一下训练") {
  return { id, text, at, status: "waiting" };
}

test("a slot that is not due yet is not sent", () => {
  const state = { ...emptyPlan("s1"), on: true, slots: [waiting("a", new Date(NOW + 60_000).toISOString())] };
  const result = applyDue(state, NOW, false);
  assert.equal(result.send, null);
  assert.equal(result.state.slots[0].status, "waiting");
});

test("a due slot sends the saved text once", () => {
  const state = { ...emptyPlan("s1"), on: true, slots: [waiting("a", new Date(NOW - 1000).toISOString(), "原文一字不差")] };
  const first = applyDue(state, NOW, false);
  assert.equal(first.send?.text, "原文一字不差");
  assert.equal(first.state.slots[0].status, "uncertain");
  const second = applyDue(first.state, NOW + 1000, false);
  assert.equal(second.send, null);
});

test("a busy session does not send", () => {
  const state = { ...emptyPlan("s1"), on: true, slots: [waiting("a", new Date(NOW - 1000).toISOString())] };
  const result = applyDue(state, NOW, true);
  assert.equal(result.send, null);
  assert.equal(result.state.slots[0].status, "busy");
});

test("pause retains waiting slots; only explicit clear removes them", () => {
  const state = {
    ...emptyPlan("s1"),
    on: true,
    slots: [
      waiting("a", new Date(NOW - 1000).toISOString()),
      { id: "b", text: "已发过", at: new Date(NOW - 10_000).toISOString(), status: "sent" },
    ],
  };
  const off = disablePlan(state);
  assert.equal(off.on, false);
  assert.deepEqual(off.slots, state.slots);
  assert.deepEqual(clearWaiting(off).slots.map((slot) => slot.id), ["b"]);
  assert.equal(applyDue(off, NOW, false).send, null);
});

test("adding and editing while paused keeps expired waiting rows and appends the new ID last", () => {
  const future = new Date(NOW + 60000).toISOString();
  const past = new Date(NOW - 1000).toISOString();
  const paused = { ...emptyPlan("s"), slots: [waiting("old", past), { ...waiting("history", past), status: "sent" }] };
  const added = addSlot(paused, "new", future, NOW, "new");
  assert.equal(added.on, false);
  assert.deepEqual(added.slots.map((s) => s.id), ["history", "old", "new"]);
  const edited = updateSlot(added, "old", { text: "changed" }, NOW);
  assert.equal(edited.on, false);
  assert.equal(edited.slots[1].status, "waiting");
  assert.equal(edited.slots.at(-1).id, "new");
});

test("unconfirmed attempts survive history trimming, clear and explicit resume", () => {
  const at = new Date(NOW - 1000).toISOString();
  const attempt = { ...waiting("a", at), status: "uncertain", attemptId: "token" };
  const history = Array.from({ length: 25 }, (_, i) => ({ ...waiting(String(i), at), status: "sent" }));
  const paused = { ...emptyPlan("s"), slots: [attempt, ...history] };
  const added = addSlot(paused, "new", new Date(NOW + 60000).toISOString(), NOW, "b");
  assert.equal(added.on, false);
  const resumed = enablePlan(clearWaiting(added), NOW);
  assert.deepEqual(resumed.slots.find(s => s.id === "a"), attempt);
  assert.equal(applyDue(resumed, NOW, false).send, null);
  assert.throws(() => updateSlot(resumed, "a", { text: "edit" }, NOW), /changed/);
});

test("explicit resume skips expired slots even inside grace and keeps future slots", () => {
  const paused = { ...emptyPlan("s1"), slots: [-1, 0, 1].map((delta) =>
    waiting(String(delta), new Date(NOW + delta).toISOString())) };
  assert.equal(settleOnResume(paused, NOW, false), paused);
  const resumed = enablePlan(paused, NOW);
  assert.deepEqual(resumed.slots.map((s) => s.status), ["missed", "missed", "waiting"]);
  assert.equal(applyDue(resumed, NOW, false).send, null);
  assert.equal(applyDue(resumed, NOW + 1, false).send.id, "1");
  assert.equal(enablePlan(resumed, NOW + 2), resumed);
});

test("automatic titles compare exact text, cannot reschedule or replace manual titles", () => {
  const at = new Date(NOW + 1000).toISOString();
  const state = disablePlan(addSlot(emptyPlan("s"), "body", at, NOW, "a", "temp", "fallback"));
  const patch = { title: "new", titleSource: "auto", expectedText: "body" };
  const updated = updateSlot(state, "a", patch, NOW);
  assert.deepEqual(updated, { ...state, slots: [{ ...state.slots[0], title: "new", titleSource: "auto" }] });
  const manual = updateSlot(updated, "a", { title: "mine" }, NOW);
  assert.equal(manual.on, false);
  assert.throws(() => updateSlot(manual, "a", patch, NOW), /manual/);
  assert.throws(() => updateSlot(state, "a", { ...patch, expectedText: " body" }, NOW), /stale/);
  for (const extra of [{ at }, { text: "edit" }, { expectedText: undefined }]) {
    assert.throws(() => updateSlot(state, "a", { ...patch, ...extra }, NOW), /auto_patch/);
  }
  for (const status of ["missed", "sent", "busy"]) {
    const done = { ...state, slots: [{ ...state.slots[0], status }] };
    assert.throws(() => updateSlot(done, "a", patch, NOW), /not_waiting/);
  }
});

test("a restart more than a few minutes late marks the slot missed and does not send", () => {
  const state = { ...emptyPlan("s1"), on: true, slots: [waiting("a", new Date(NOW - PLAN_GRACE_MS - 1).toISOString())] };
  const result = applyDue(state, NOW, false);
  assert.equal(result.send, null);
  assert.equal(result.state.slots[0].status, "missed");
  const resumed = settleOnResume(state, NOW, false);
  assert.equal(resumed.slots[0].status, "missed");
});

test("a restart inside the grace window leaves the slot waiting so it can still be sent", () => {
  const state = { ...emptyPlan("s1"), on: true, slots: [waiting("a", new Date(NOW - 1000).toISOString(), "原文")] };
  const resumed = settleOnResume(state, NOW, false);
  assert.equal(resumed.slots[0].status, "waiting");
  assert.equal(applyDue(resumed, NOW, false).send?.text, "原文");
});

test("deleting a waiting slot keeps it from firing", () => {
  const state = { ...emptyPlan("s1"), on: true, slots: [waiting("a", new Date(NOW - 1000).toISOString())] };
  const removed = removeWaiting(state, "a");
  assert.equal(applyDue(removed, NOW, false).send, null);
});

test("adding a slot keeps the typed text and turns Plan on", () => {
  const next = addSlot(emptyPlan("s1"), "  明早看日志  ", new Date(NOW + 3600_000).toISOString(), NOW, "id1");
  assert.equal(next.on, true);
  assert.equal(next.slots[0].text, "明早看日志");
  assert.equal(next.slots[0].status, "waiting");
});

test("a plan keeps an optional subject that can be edited later", () => {
  const added = addSlot(emptyPlan("s1"), "正文内容", new Date(NOW + 3600_000).toISOString(), NOW, "id1", "  明早检查  ");
  assert.equal(added.slots[0].title, "明早检查");
  const updated = updateSlot(added, "id1", { title: "新主题", text: "新正文" }, NOW);
  assert.equal(updated.slots[0].title, "新主题");
  assert.equal(updated.slots[0].text, "新正文");
  const cleared = updateSlot(updated, "id1", { title: "" }, NOW);
  assert.equal(cleared.slots[0].title, "");
});

test("a time already past the grace window is refused", () => {
  assert.throws(
    () => addSlot(emptyPlan("s1"), "太晚了", new Date(NOW - PLAN_GRACE_MS - 1).toISOString(), NOW, "id1"),
    /past/,
  );
});

test("the runner sends an ordinary prompt and does not revive plan alarms", () => {
  const runner = readFileSync(new URL("./plan-runner.ts", import.meta.url), "utf8");
  const route = readFileSync(new URL("../app/api/sessions/[id]/plan/route.ts", import.meta.url), "utf8");
  assert.match(runner, /type:\s*"prompt"/);
  assert.doesNotMatch(runner, /steer|followUp|follow_up|capturePlanAlarm|plan-alarms/);
  assert.doesNotMatch(route, /capturePlanAlarm|plan-alarms/);
  const rpc = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  assert.doesNotMatch(rpc, /capturePlanAlarm/);
});

test("editing a waiting slot keeps its text and time while staying pending", () => {
  const state = {
    ...emptyPlan("s1"),
    on: true,
    slots: [waiting("a", new Date(NOW + 3600_000).toISOString(), "旧内容")],
  };
  const updated = updateSlot(state, "a", { text: "  新内容  " }, NOW);
  assert.equal(updated.slots[0].text, "新内容");
  assert.equal(updated.slots[0].status, "waiting");
  assert.equal(updated.slots[0].at, state.slots[0].at);
});

test("rescheduling a finished slot puts it back in the waiting queue", () => {
  const state = {
    ...emptyPlan("s1"),
    on: true,
    slots: [{ id: "a", text: "已发", at: new Date(NOW - 3600_000).toISOString(), status: "sent" }],
  };
  const updated = updateSlot(state, "a", { text: "再来一次", at: new Date(NOW + 600_000).toISOString() }, NOW);
  assert.equal(updated.slots[0].status, "waiting");
  assert.equal(updated.slots[0].text, "再来一次");
  assert.equal(applyDue(updated, NOW, false).send, null);
  assert.equal(applyDue(updated, NOW + 600_000, false).send?.text, "再来一次");
});

test("editing refuses empty text, past times, and missing ids", () => {
  const state = {
    ...emptyPlan("s1"),
    on: true,
    slots: [waiting("a", new Date(NOW + 3600_000).toISOString(), "x")],
  };
  assert.throws(() => updateSlot(state, "a", { text: "   " }, NOW), /empty/);
  assert.throws(() => updateSlot(state, "a", { at: new Date(NOW - PLAN_GRACE_MS - 1).toISOString() }, NOW), /past/);
  assert.throws(() => updateSlot(state, "missing", { text: "y" }, NOW), /missing/);
});
