import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  interruptSteer,
  linkAbortSignals,
  registerSteerInterrupt,
  wrapToolsForSteerInPlace,
} = await createJiti(import.meta.url).import("./bash-steer-interrupt.ts");

test("steer interrupt is scoped to one session", () => {
  const seen = [];
  const releaseA = registerSteerInterrupt("a", () => seen.push("a"));
  const releaseB = registerSteerInterrupt("b", () => seen.push("b"));
  interruptSteer("a");
  assert.deepEqual(seen, ["a"]);
  interruptSteer("b");
  assert.deepEqual(seen, ["a", "b"]);
  releaseA();
  releaseB();
});

test("wrapping a tool aborts only that session's execute", async () => {
  const calls = [];
  const tool = {
    name: "read",
    async execute(_id, _params, signal) {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        setTimeout(resolve, 50);
      });
      calls.push("finished");
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
  wrapToolsForSteerInPlace("s1", [tool]);
  wrapToolsForSteerInPlace("s1", [tool]);
  const pending = tool.execute("c1", {}, undefined);
  interruptSteer("other");
  interruptSteer("s1");
  await assert.rejects(pending, /aborted/);
  assert.deepEqual(calls, []);
});

test("linkAbortSignals fires when either signal aborts", () => {
  const a = new AbortController();
  const linked = linkAbortSignals([a.signal]);
  assert.equal(linked.aborted, false);
  a.abort();
  assert.equal(linked.aborted, true);
});
