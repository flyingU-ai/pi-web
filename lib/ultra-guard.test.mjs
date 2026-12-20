import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  clearAllUltraTasksForTests,
  commitUltraSpawn,
  recordUltraChildToken,
  releaseUltraSpawn,
  reserveUltraSpawn,
  resetUltraTask,
  ultraTaskSnapshot,
} = await jiti.import("./ultra-guard.ts");

const limits = {
  maxConcurrent: 3,
  localMaxConcurrent: 1,
  maxSubagents: 2,
  maxDepth: 1,
  tokenBudget: 1000,
  subagentMaxTurns: 20,
};

test.beforeEach(() => clearAllUltraTasksForTests());

test("reservations count toward the max subagents limit and can be released or committed", () => {
  resetUltraTask("parent", 100);
  const snap = ultraTaskSnapshot("parent", 150);
  assert.equal(snap.totalTokens, 50);

  const first = reserveUltraSpawn("parent", limits, snap);
  assert.equal(first.ok, true);
  const second = reserveUltraSpawn("parent", limits, snap);
  assert.equal(second.ok, true);
  const blocked = reserveUltraSpawn("parent", limits, snap);
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /at most 2 subagents/);

  releaseUltraSpawn("parent", first.reservationId);
  const third = reserveUltraSpawn("parent", limits, snap);
  assert.equal(third.ok, true);
  commitUltraSpawn("parent", second.reservationId, "child-1");
  commitUltraSpawn("parent", third.reservationId, "child-2");
  const after = ultraTaskSnapshot("parent", 150);
  assert.equal(after.spawned, 2);
  assert.equal(after.reserved, 0);
  const final = reserveUltraSpawn("parent", limits, after);
  assert.equal(final.ok, false);
});

test("token budget counts parent spend and child spend", () => {
  resetUltraTask("parent", 100);
  recordUltraChildToken("parent", "child-1", 400);
  // Parent spend is measured from the task baseline.
  assert.equal(ultraTaskSnapshot("parent", 300).totalTokens, 600);
  // A later live total can only raise the recorded child total.
  assert.equal(ultraTaskSnapshot("parent", 300, (id) => (id === "child-1" ? 700 : 0)).totalTokens, 900);
  assert.equal(ultraTaskSnapshot("parent", 300, (id) => (id === "child-1" ? 100 : 0)).totalTokens, 600);

  const snap = ultraTaskSnapshot("parent", 700);
  assert.equal(snap.totalTokens, 1000);
  const denied = reserveUltraSpawn("parent", limits, snap);
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /token budget exhausted/);
});

test("resetUltraTask starts a fresh task window", () => {
  resetUltraTask("parent", 0);
  const first = reserveUltraSpawn("parent", limits, ultraTaskSnapshot("parent", 0));
  commitUltraSpawn("parent", first.reservationId, "child-1");
  recordUltraChildToken("parent", "child-1", 900);
  resetUltraTask("parent", 200);
  const snap = ultraTaskSnapshot("parent", 200, () => 0);
  assert.equal(snap.spawned, 0);
  assert.equal(snap.totalTokens, 0);
});
