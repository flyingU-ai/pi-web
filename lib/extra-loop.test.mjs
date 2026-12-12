import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  buildContinuation,
  classifyTrainStatus,
  commitSent,
  emptyExtra,
  extractTaskIds,
  planArm,
  planTick,
  rememberGoal,
  setExtraEnabled,
} from "./extra-loop.ts";

const TASK = "045e550b0660c5c00";

function running(id = TASK) {
  return { [id]: { exitCode: 0, stdout: JSON.stringify({ state: "Running" }) } };
}

function finished(id = TASK, state = "Succeeded") {
  return { [id]: { exitCode: 0, stdout: JSON.stringify({ state }) } };
}

test("task ids come from a task label, not a longer hash", () => {
  const text = [
    "sha 0284a5a218f838ad805bcf37bd91a6e5fe149ed1597dc42aed8b0f5ed4fc45fd",
    `task \`${TASK}\``,
    "任务 045e2accaa1a1c00 已结束",
  ].join("\n");
  assert.deepEqual(extractTaskIds(text), [TASK, "045e2accaa1a1c00"]);
});

test("running training does not send a prompt", () => {
  const armed = planArm({ ...emptyExtra("s"), on: true }, `task ${TASK}`, running());
  assert.equal(armed.phase, "watching");
  assert.deepEqual(armed.watching, [TASK]);
  const tick = planTick({
    state: armed,
    busy: false,
    tail: "",
    summary: "闸门还没过",
    statuses: running(),
    logs: {},
  });
  assert.equal(tick.send, null);
});

test("a finished task sends the goal, the log, and the previous summary once", () => {
  const state = {
    ...emptyExtra("s"),
    on: true,
    goal: "完成第13章",
    watching: [TASK],
    phase: "watching",
  };
  const tick = planTick({
    state,
    busy: false,
    tail: "上一轮还在跑",
    summary: "A3 冒烟过了，全量还在跑",
    statuses: finished(TASK, "Failed"),
    logs: { [TASK]: "loss .66\nOOM" },
    sentAt: "2026-12-13T12:00:00+08:00",
  });
  assert.ok(tick.send);
  assert.match(tick.send, /完成第13章/);
  assert.match(tick.send, /OOM/);
  assert.match(tick.send, /A3 冒烟过了/);
  assert.match(tick.send, /对照项目目标总结/);
  assert.deepEqual(tick.state.inflight, [TASK]);

  const sent = commitSent(tick.state, [TASK], "terminal", "2026-12-13T12:00:01+08:00");
  const again = planTick({
    state: sent,
    busy: false,
    tail: tick.send,
    summary: "已经续过",
    statuses: finished(),
    logs: { [TASK]: "OOM" },
  });
  assert.equal(again.send, null);
  assert.equal(again.state.watching.length, 0);
});

test("status command failure does not send", () => {
  const tick = planTick({
    state: { ...emptyExtra("s"), on: true, watching: [TASK], phase: "watching" },
    busy: false,
    tail: "",
    summary: "总结",
    statuses: { [TASK]: { exitCode: 1, stdout: "missing token" } },
    logs: {},
  });
  assert.equal(tick.send, null);
  assert.equal(tick.state.phase, "query-error");
  assert.deepEqual(tick.state.watching, [TASK]);
});

test("a busy session and a disabled loop do not send", () => {
  const watching = { ...emptyExtra("s"), on: true, goal: "目标", watching: [TASK] };
  const busy = planTick({
    state: watching,
    busy: true,
    tail: "",
    summary: "总结",
    statuses: finished(),
    logs: { [TASK]: "done" },
  });
  assert.equal(busy.send, null);
  assert.deepEqual(busy.state.watching, [TASK]);

  const off = planTick({
    state: setExtraEnabled(watching, false),
    busy: false,
    tail: "",
    summary: "总结",
    statuses: finished(),
    logs: { [TASK]: "done" },
  });
  assert.equal(off.send, null);
  assert.equal(off.state.on, false);
  assert.deepEqual(off.state.watching, []);
});

test("turning extra back on keeps the next prompt as the goal", () => {
  const off = setExtraEnabled({ ...emptyExtra("s"), on: true, goal: "旧目标", watching: [TASK] }, false);
  const on = setExtraEnabled(off, true);
  assert.equal(on.goal, "");
  assert.deepEqual(on.watching, []);
  const withGoal = rememberGoal(on, "  新的项目目标  ");
  assert.equal(withGoal.goal, "新的项目目标");
  assert.equal(rememberGoal(withGoal, "另一句").goal, "新的项目目标");
});

test("an already finished task does not arm another wait", () => {
  const armed = planArm(
    { ...emptyExtra("s"), on: true, goal: "目标" },
    `task ${TASK} Succeeded`,
    finished(),
  );
  assert.equal(armed.phase, "idle");
  assert.deepEqual(armed.watching, []);
});

test("nested and plain status text both classify", () => {
  assert.equal(classifyTrainStatus(JSON.stringify({ data: { status: "Succeeded" } }), 0), "terminal");
  assert.equal(classifyTrainStatus('{"state":"Running"}', 0), "running");
  assert.equal(classifyTrainStatus("Canceled", 0), "unknown");
  assert.equal(classifyTrainStatus("", 0), "unknown");
});

test("the continuation is one ordinary prompt and the loop does not steer", async () => {
  const message = buildContinuation({ goal: "目标", record: "记录", summary: "总结" });
  assert.match(message, /^你的项目目标：/);
  const runner = await readFile(new URL("./extra-runner.ts", import.meta.url), "utf8");
  assert.match(runner, /type: "prompt"/);
  assert.doesNotMatch(runner, /steer|followUp|follow_up|capturePlanAlarm/);
  const rpc = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  assert.match(rpc, /onExtraTurnComplete/);
  assert.doesNotMatch(rpc, /capturePlanAlarm/);
});
