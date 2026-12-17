import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildContinuation,
  classifyTrainStatus,
  commitSent,
  emptyExtra,
  expandCodeHomeMentions,
  extractTaskIds,
  locateManifest,
  parseSessionLines,
  markMissingCredentials,
  planArm,
  planTick,
  platformFromRecord,
  rememberGoal,
  scrubSecret,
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
    "task 0284a5a218f838ad805bcf37bd91a6e5fe149ed1597dc42aed8b0f5ed4fc45fd",
    `task \`${TASK}\``,
    "任务 045e2accaa1a1c00 已结束",
    "submitted task 045e91b661a1c06.",
    "sha 0284a5a218f838ad805bcf37bd91a6e5fe149ed1597dc42aed8b0f5ed4fc45fd：Running",
    "H20 A3v2 045e951b661a1c00：Running",
    "任务已创建: 045e951b661a1c00",
    "ai-cli train status 045e951b661a1c00",
  ].join("\n");
  assert.deepEqual(extractTaskIds(text), [TASK, "045e2accaa1a1c00", "045e91b661a1c06", "045e951b661a1c00"]);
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
  assert.match(tick.state.note, new RegExp(TASK));
  assert.match(tick.state.note, /missing token/);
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

test("a query failure does not send once the platform says the task already finished", () => {
  const armed = planArm(
    { ...emptyExtra("s"), on: true, watching: [TASK], phase: "query-error" },
    `status ${TASK}`,
    { [TASK]: { exitCode: 0, stdout: "状态: Succeed" } },
  );
  assert.equal(armed.phase, "idle");
  assert.deepEqual(armed.watching, []);
  const waiting = planArm(
    { ...emptyExtra("s"), on: true, watching: [TASK], phase: "watching" },
    `status ${TASK}`,
    { [TASK]: { exitCode: 0, stdout: "状态: Succeed" } },
  );
  assert.deepEqual(waiting.watching, [TASK]);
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
  assert.equal(classifyTrainStatus(JSON.stringify({
    status: "Running",
    workflow_state: { phases: [{ status: "失败" }] },
  }), 0), "running");
  assert.equal(classifyTrainStatus(JSON.stringify({
    workflow_state: { phases: [{ status: "Running" }] },
  }), 0), "unknown");
  assert.equal(classifyTrainStatus("名称: job\n状态: Running\nID: 045e951b661a1c00\n", 0), "running");
  assert.equal(classifyTrainStatus("ID: 045e951b661a1c00\n状态: 运行中\n", 1), "running");
  assert.equal(classifyTrainStatus("状态: Failed\n", 0), "terminal");
  assert.equal(classifyTrainStatus("状态: Succeed\n", 0), "terminal");
  assert.equal(classifyTrainStatus("状态: Cancel\n", 0), "terminal");
  assert.equal(classifyTrainStatus("Canceled", 0), "unknown");
  assert.equal(classifyTrainStatus("", 0), "unknown");
});

test("a running id replaces an older id the platform cannot find", () => {
  const live = "045e951b661a1c00";
  const user = JSON.stringify({
    type: "message",
    message: { role: "user", content: [{ type: "text", text: "握手" }] },
  });
  const bash = JSON.stringify({
    type: "message",
    message: {
      role: "bashExecution",
      command: "ai-cli train status",
      output: `${live}：Running`,
    },
  });
  const { turnText } = parseSessionLines([user, bash]);
  const armed = planArm(
    { ...emptyExtra("s"), on: true, watching: [TASK] },
    `${turnText}\n任务 ${TASK}`,
    {
      [TASK]: { exitCode: 1, stdout: "task not found" },
      [live]: { exitCode: 0, stdout: JSON.stringify({ status: "Running" }) },
    },
  );
  assert.deepEqual(armed.watching, [live]);
  assert.equal(armed.phase, "watching");
  const expanded = expandCodeHomeMentions(
    "凭证在 @code/home/LitDeepFlow/.manifest.json",
    (virtualPath) => (virtualPath === "code/home/LitDeepFlow/.manifest.json"
      ? "/home/zones/flyingu/home/LitDeepFlow/.manifest.json"
      : virtualPath),
  );
  assert.equal(
    locateManifest(expanded, (path) => path === "/home/zones/flyingu/home/LitDeepFlow/.manifest.json"),
    "/home/zones/flyingu/home/LitDeepFlow/.manifest.json",
  );
  const absolute = "/dataset/coco_fu/pool/.agent/code/home/LitDeepFlow/train";
  assert.equal(expandCodeHomeMentions(absolute, () => "/should-not-replace"), absolute);
});

test("credentials stay out of the continuation and a missing manifest does not send", async () => {
  const secret = "test-token-value";
  const scrubbed = scrubSecret(`state ok ${secret}`, secret);
  const message = buildContinuation({ goal: "完成第13章", record: scrubbed, summary: "总结" });
  assert.equal(message.includes(secret), false);
  const missing = markMissingCredentials({ ...emptyExtra("s"), on: true, watching: [TASK] }, "没有找到项目 .manifest.json，不会自动发送");
  const tick = planTick({
    state: missing,
    busy: false,
    tail: "",
    summary: "总结",
    statuses: finished(),
    logs: { [TASK]: secret },
  });
  assert.equal(missing.phase, "missing-credentials");
  assert.deepEqual(missing.watching, []);
  assert.equal(tick.send, null);

  const root = await mkdtemp(join(tmpdir(), "extra-manifest-"));
  try {
    const project = join(root, "LitDeepFlow");
    const manifest = join(project, ".manifest.json");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(project);
    await writeFile(manifest, JSON.stringify({
      project: { name: "LitDeepFlow" },
      platform: { token: secret, cluster_id: "aoi", space_id: "space" },
    }));
    const located = locateManifest(
      "cd /dataset/coco_fu/code/LitDeepFlow/train && echo ok",
      (path) => path === "/dataset/coco_fu/code/LitDeepFlow/.manifest.json",
    );
    assert.equal(located, "/dataset/coco_fu/code/LitDeepFlow/.manifest.json");
    const creds = platformFromRecord(JSON.parse(await readFile(manifest, "utf8")), "LitDeepFlow");
    assert.equal(creds?.projectName, "LitDeepFlow");
    assert.equal(creds?.token, secret);
    await writeFile(manifest, JSON.stringify({ platform: { token: "<X-AI-Token>", cluster_id: "aoi", space_id: "space" } }));
    assert.equal(platformFromRecord(JSON.parse(await readFile(manifest, "utf8")), "LitDeepFlow"), null);
    assert.equal(platformFromRecord({ platform: { token: secret, cluster_id: "aoi" } }, "LitDeepFlow"), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the continuation is one ordinary prompt and the loop does not steer", async () => {
  const message = buildContinuation({ goal: "目标", record: "记录", summary: "总结" });
  assert.match(message, /^你的项目目标：/);
  const store = await readFile(new URL("./extra-store.ts", import.meta.url), "utf8");
  assert.match(store, /platformFromRecord/);
  assert.match(store, /includes\("\.\."\)/);
  const runner = await readFile(new URL("./extra-runner.ts", import.meta.url), "utf8");
  assert.match(runner, /type: "prompt"/);
  assert.match(runner, /lexicalAdminCodePath/);
  assert.match(runner, /AI_TOKEN: creds\.token/);
  const loop = await readFile(new URL("./extra-loop.ts", import.meta.url), "utf8");
  assert.match(loop, /bashExecution/);
  assert.doesNotMatch(runner, /--token/);
  assert.doesNotMatch(runner, /steer|followUp|follow_up|capturePlanAlarm/);
  const rpc = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  assert.match(rpc, /onExtraTurnComplete/);
  assert.doesNotMatch(rpc, /capturePlanAlarm/);
});
