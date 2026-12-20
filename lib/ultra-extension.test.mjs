import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createUltraExtension, ULTRA_EXTENSION_NAME } = await jiti.import("./ultra-extension.ts");
const { setUltraOn } = await jiti.import("./ultra-mode.ts");
const {
  clearAllUltraTasksForTests,
  commitUltraSpawn,
  reserveUltraSpawn,
  resetUltraTask,
  ultraTaskSnapshot,
} = await jiti.import("./ultra-guard.ts");

function loadHandlers(extension) {
  const handlers = new Map();
  extension.factory({
    on: (event, handler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  });
  return handlers;
}

const limits = {
  maxConcurrent: 3,
  localMaxConcurrent: 1,
  maxSubagents: 6,
  maxDepth: 1,
  tokenBudget: 2_000_000,
  subagentMaxTurns: 20,
};

test.beforeEach(() => clearAllUltraTasksForTests());

test("appends Ultra orchestration instructions only while enabled", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-ultra-ext-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionFile = join(root, "session.jsonl");
  const extension = createUltraExtension({
    getSessionFile: () => sessionFile,
    getSessionId: () => "session-1",
    getParentTokens: () => 10,
    getProviderId: () => "qwen-token-plan-cn",
    readLimits: () => limits,
  });
  assert.equal(extension.name, ULTRA_EXTENSION_NAME);
  assert.equal(extension.hidden, true);
  const handler = loadHandlers(extension).get("before_agent_start");
  const userEvent = { type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "BASE" };

  assert.equal(await handler(userEvent, {}), undefined);

  setUltraOn(sessionFile, "session-1", true);
  const result = await handler(userEvent, {});
  assert.match(result.systemPrompt, /^BASE\n\n## Ultra multi-agent mode/);
  assert.match(result.systemPrompt, /at most 6 subagents/);
  assert.match(result.systemPrompt, /concurrency 3/);

  setUltraOn(sessionFile, "session-1", false);
  assert.equal(await handler(userEvent, {}), undefined);
});

test("a new user run resets task counters; custom-message runs do not", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-ultra-ext-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionFile = join(root, "session.jsonl");
  setUltraOn(sessionFile, "session-1", true);
  const handler = loadHandlers(createUltraExtension({
    getSessionFile: () => sessionFile,
    getSessionId: () => "session-1",
    getParentTokens: () => 50,
    getProviderId: () => "openai",
    readLimits: () => ({ ...limits, maxSubagents: 1 }),
  })).get("before_agent_start");

  resetUltraTask("session-1", 0);
  const reserved = reserveUltraSpawn("session-1", { ...limits, maxSubagents: 1 }, ultraTaskSnapshot("session-1", 0));
  assert.equal(reserved.ok, true);
  commitUltraSpawn("session-1", reserved.reservationId, "child-1");
  assert.equal(ultraTaskSnapshot("session-1", 50).spawned, 1);

  await handler({ type: "before_agent_start", messageType: "custom", message: {}, systemPrompt: "BASE" }, {});
  assert.equal(ultraTaskSnapshot("session-1", 50).spawned, 1);

  await handler({ type: "before_agent_start", messageType: "user", prompt: "next", systemPrompt: "BASE" }, {});
  const fresh = ultraTaskSnapshot("session-1", 50);
  assert.equal(fresh.spawned, 0);
  assert.equal(fresh.totalTokens, 0);
});
