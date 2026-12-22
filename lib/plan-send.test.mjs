import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  addSlot,
  applyDue,
  disablePlan,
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
  assert.equal(first.state.slots[0].status, "sent");
  const second = applyDue(first.state, NOW + 1000, false);
  assert.equal(second.send, null);
});

test("a busy session does not send", () => {
  const state = { ...emptyPlan("s1"), on: true, slots: [waiting("a", new Date(NOW - 1000).toISOString())] };
  const result = applyDue(state, NOW, true);
  assert.equal(result.send, null);
  assert.equal(result.state.slots[0].status, "busy");
});

test("turning Plan off drops waiting slots and sends nothing", () => {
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
  assert.deepEqual(off.slots.map((slot) => slot.id), ["b"]);
  assert.equal(applyDue(off, NOW, false).send, null);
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
