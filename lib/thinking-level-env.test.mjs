import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { envThinkingLevel } = await createJiti(import.meta.url).import("./thinking-level-env.ts");

test("reads a valid PI_THINKING_LEVEL", () => {
  assert.equal(envThinkingLevel("low"), "low");
  assert.equal(envThinkingLevel(" HIGH "), "high");
  assert.equal(envThinkingLevel(""), undefined);
  assert.equal(envThinkingLevel("nope"), undefined);
  assert.equal(envThinkingLevel(undefined), undefined);
});
