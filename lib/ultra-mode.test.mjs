import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  ULTRA_DEFAULTS,
  buildUltraPrompt,
  isLocalProvider,
  readUltra,
  readUltraLimits,
  setUltraOn,
  ultraConcurrencyForProvider,
  ultraPathForSession,
} = await jiti.import("./ultra-mode.ts");

test("Ultra limits default to the agreed guardrails and honor env overrides", () => {
  assert.deepEqual(readUltraLimits({}), {
    maxConcurrent: 3,
    localMaxConcurrent: 1,
    maxSubagents: 6,
    maxDepth: 1,
    tokenBudget: 2_000_000,
    subagentMaxTurns: 20,
  });
  assert.equal(ULTRA_DEFAULTS.maxSubagents, 6);
  const custom = readUltraLimits({
    PI_WEB_ULTRA_MAX_CONCURRENT: "5",
    PI_WEB_ULTRA_LOCAL_MAX_CONCURRENT: "2",
    PI_WEB_ULTRA_MAX_SUBAGENTS: "9",
    PI_WEB_ULTRA_TOKEN_BUDGET: "123456",
    PI_WEB_ULTRA_SUBAGENT_MAX_TURNS: "7",
  });
  assert.equal(custom.maxConcurrent, 5);
  assert.equal(custom.localMaxConcurrent, 2);
  assert.equal(custom.maxSubagents, 9);
  assert.equal(custom.tokenBudget, 123456);
  assert.equal(custom.subagentMaxTurns, 7);
  // Invalid and out-of-range values fall back to defaults.
  const invalid = readUltraLimits({
    PI_WEB_ULTRA_MAX_CONCURRENT: "0",
    PI_WEB_ULTRA_MAX_SUBAGENTS: "x",
    PI_WEB_ULTRA_TOKEN_BUDGET: "-1",
  });
  assert.equal(invalid.maxConcurrent, 3);
  assert.equal(invalid.maxSubagents, 6);
  assert.equal(invalid.tokenBudget, 2_000_000);
});

test("local providers use the lower local concurrency", () => {
  const limits = readUltraLimits({});
  assert.equal(isLocalProvider("llamacpp"), true);
  assert.equal(isLocalProvider("llamacpp-gguf"), true);
  assert.equal(isLocalProvider("openai"), false);
  assert.equal(ultraConcurrencyForProvider(limits, "llamacpp"), 1);
  assert.equal(ultraConcurrencyForProvider(limits, "qwen-token-plan-cn"), 3);
  assert.equal(ultraConcurrencyForProvider(limits, "openai"), 3);
});

test("Ultra state is persisted per session file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-ultra-mode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionFile = join(root, "session.jsonl");
  assert.equal(readUltra(sessionFile, "s1").on, false);
  assert.equal(ultraPathForSession(sessionFile), `${sessionFile}.ultra.json`);

  setUltraOn(sessionFile, "s1", true);
  assert.deepEqual(readUltra(sessionFile, "s1"), { version: 1, sessionId: "s1", on: true });
  setUltraOn(sessionFile, "s1", false);
  assert.equal(readUltra(sessionFile, "s1").on, false);
});

test("Ultra prompt keeps thinking unchanged and states the guardrails", () => {
  const prompt = buildUltraPrompt(readUltraLimits({}), "qwen-token-plan-cn");
  assert.match(prompt, /thinking level is unchanged/i);
  assert.match(prompt, /Agent/);
  assert.match(prompt, /at most 6 subagents/);
  assert.match(prompt, /max depth 1/);
  assert.match(prompt, /concurrency 3/);
  assert.match(prompt, /2,000,000/);
  assert.match(prompt, /do the work yourself/i);
  const local = buildUltraPrompt(readUltraLimits({}), "llamacpp");
  assert.match(local, /concurrency 1/);
});
