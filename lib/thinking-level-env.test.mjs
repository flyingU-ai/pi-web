import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { envThinkingLevel, startupThinkingLevel, thinkingLevelAfterModelChange } = await createJiti(import.meta.url).import("./thinking-level-env.ts");

test("reads a valid PI_THINKING_LEVEL", () => {
  assert.equal(envThinkingLevel("low"), "low");
  assert.equal(envThinkingLevel(" HIGH "), "high");
  assert.equal(envThinkingLevel(""), undefined);
  assert.equal(envThinkingLevel("nope"), undefined);
  assert.equal(envThinkingLevel(undefined), undefined);
});

test("1214 per-model max beats the lab low env, and leaving it restores low", () => {
  assert.equal(startupThinkingLevel(undefined, "max", "low", undefined), "max");
  assert.equal(startupThinkingLevel(undefined, undefined, "low", "high"), "low");
  assert.equal(startupThinkingLevel("high", "max", "low", undefined), "high");
  assert.equal(thinkingLevelAfterModelChange("max", undefined, "low"), "max");
  assert.equal(thinkingLevelAfterModelChange(undefined, "max", "low"), "low");
  assert.equal(thinkingLevelAfterModelChange(undefined, undefined, "low"), undefined);
});
