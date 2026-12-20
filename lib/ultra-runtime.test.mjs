import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
const { setUltraOn } = await jiti.import("./ultra-mode.ts");
const { clearAllUltraTasksForTests, resetUltraTask } = await jiti.import("./ultra-guard.ts");

function childMeta(parentSessionPath, parentSessionId = "parent") {
  return {
    type: "custom",
    customType: "pi-web:subagent",
    data: {
      version: 1,
      parentSessionId,
      parentSessionPath,
      parentToolCallId: "old-call",
      profile: "explore",
      description: "old task",
      task: "old",
      runInBackground: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      resourceSnapshot: { version: 1, appendSystemPrompt: [], tools: [], loadSkills: false, loadExtensions: false },
    },
  };
}

function resultEntry() {
  return {
    type: "custom",
    customType: "pi-web:subagent-result",
    data: { version: 1, status: "completed", completedAt: "2026-01-01T00:01:00.000Z", result: "old result" },
  };
}

function makeFixture(root, { parentEntries = [], parentTokens = 0, childEntries = [childMeta(join(root, "parent.jsonl")), resultEntry()] } = {}) {
  const parentFile = join(root, "parent.jsonl");
  const childFile = join(root, "child.jsonl");
  const entries = [...childEntries];
  const childInner = {
    sessionId: "child",
    sessionFile: childFile,
    sessionManager: {
      getEntries: () => entries,
      appendCustomEntry: (type, data) => entries.push({ type: "custom", customType: type, data }),
    },
    prompt: async () => {},
    getLastAssistantText: () => "done",
    getSessionStats: () => ({ tokens: { total: 10 } }),
    abort: async () => {},
  };
  const child = { inner: childInner, sessionFile: childFile, cwd: root, isAlive: () => true, isRunning: () => false, waitUntilReady: async () => {} };
  const parent = {
    inner: {
      sessionManager: { getSessionId: () => "parent", getEntries: () => parentEntries },
      model: { provider: "qwen-token-plan-cn" },
      getSessionStats: () => ({ tokens: { total: parentTokens } }),
    },
    sessionFile: parentFile,
    cwd: root,
    isAlive: () => true,
    isRunning: () => false,
    waitUntilReady: async () => {},
  };
  const controller = createSubagentController({
    getSession: (id) => id === "child" ? child : id === "parent" ? parent : undefined,
    registerSession: () => {},
    reopenSession: async () => child,
    resolveSessionPath: async (id) => id === "child" ? childFile : id === "parent" ? parentFile : null,
    invalidateSessionList: () => {},
    isBuiltInSubagentsEnabled: () => true,
  });
  return { controller, parent, childFile, parentFile };
}

test.beforeEach(() => clearAllUltraTasksForTests());
test.afterEach(() => {
  delete process.env.PI_WEB_ULTRA_MAX_SUBAGENTS;
  delete process.env.PI_WEB_ULTRA_TOKEN_BUDGET;
});

test("Ultra limits subagents per task to maxSubagents", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-ultra-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.PI_WEB_ULTRA_MAX_SUBAGENTS = "1";
  const { controller, parent, parentFile } = makeFixture(root);
  setUltraOn(parentFile, "parent", true);
  resetUltraTask("parent", 0);

  const first = await controller.extensionRuntime.resume({
    parentContext: parent.inner,
    parentToolCallId: "new-call",
    sessionId: "child",
    task: "continue",
    description: "Continue",
  });
  await first.completion;

  await assert.rejects(
    controller.extensionRuntime.resume({
      parentContext: parent.inner,
      parentToolCallId: "new-call-2",
      sessionId: "child",
      task: "continue again",
      description: "Continue again",
    }),
    /Ultra limit reached: at most 1 subagents per task/,
  );
});

test("Ultra rejects nested subagents (max depth 1)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-ultra-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parentFile = join(root, "parent.jsonl");
  // Parent session itself carries subagent metadata.
  const { controller, parent } = makeFixture(root, { parentEntries: [childMeta(parentFile)] });
  setUltraOn(parentFile, "parent", true);
  await assert.rejects(
    controller.extensionRuntime.resume({
      parentContext: parent.inner,
      parentToolCallId: "call",
      sessionId: "child",
      task: "nested",
      description: "Nested",
    }),
    /Ultra max depth is 1/,
  );
});

test("Ultra rejects new subagents after the token budget is exhausted", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-ultra-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.PI_WEB_ULTRA_TOKEN_BUDGET = "1000";
  const { controller, parent, parentFile } = makeFixture(root, { parentTokens: 1500 });
  setUltraOn(parentFile, "parent", true);
  resetUltraTask("parent", 0);
  await assert.rejects(
    controller.extensionRuntime.resume({
      parentContext: parent.inner,
      parentToolCallId: "call",
      sessionId: "child",
      task: "over budget",
      description: "Over budget",
    }),
    /Ultra token budget exhausted/,
  );
});

test("non-Ultra sessions keep using the normal subagent path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-ultra-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.PI_WEB_ULTRA_MAX_SUBAGENTS = "1";
  const { controller, parent, parentFile } = makeFixture(root);
  // Ultra sidecar is absent: the normal resume path does not apply Ultra limits.
  const first = await controller.extensionRuntime.resume({
    parentContext: parent.inner,
    parentToolCallId: "a",
    sessionId: "child",
    task: "one",
    description: "One",
  });
  await first.completion;
  const second = await controller.extensionRuntime.resume({
    parentContext: parent.inner,
    parentToolCallId: "b",
    sessionId: "child",
    task: "two",
    description: "Two",
  });
  assert.equal((await second.completion).status, "completed");
  assert.equal(parentFile.endsWith("parent.jsonl"), true);
});
