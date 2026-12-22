import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { SubagentQueue } = await createJiti(import.meta.url).import("./subagent-queue.ts");

const { subagentTarget } = await createJiti(import.meta.url).import("./subagent-scheduler.ts");
const noop = () => {};

test("20 jobs rotate between parents with endpoint and parent limits", async () => {
  const queue = new SubagentQueue();
  const starts = [];
  const active = [0, 0, 0, 0];
  const target = { key: "shared", limit: 3 };
  const jobs = Array.from({ length: 20 }, (_, i) => {
    const p = Math.floor(i / 5);
    return queue.enqueue(String(p), 2, async () => {
      starts.push(i);
      assert.ok(++active[p] <= 2);
      assert.ok(active.reduce((a, b) => a + b) <= 3);
      await new Promise(resolve => setImmediate(resolve));
      active[p]--;
    }, noop, undefined, target).promise;
  });
  assert.deepEqual(starts, [0, 1, 5]);
  await Promise.all(jobs);
  assert.deepEqual(starts.slice(3, 7), [10, 15, 2, 6]);
  for (let p = 0; p < 4; p++) {
    assert.deepEqual(starts.filter(i => Math.floor(i / 5) === p), [0,1,2,3,4].map(i => i + p * 5));
  }
});

test("sync throws and rejections release both slots", async () => {
  const queue = new SubagentQueue();
  const submit = run => queue.enqueue("p", 1, run, noop, undefined, { key: "x", limit: 1 }).promise;
  await Promise.all([
    assert.rejects(submit(() => { throw Error("sync"); }), /sync/),
    assert.rejects(submit(async () => { throw Error("async"); }), /async/),
    submit(async () => 42).then(value => assert.equal(value, 42)),
  ]);
});

test("429 backs off only the affected endpoint without replaying writes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queue = new SubagentQueue();
  const calls = [];
  const submit = (id, run, url = "http://localhost:8080/v1/") => {
    const target = subagentTarget({ provider: id, baseUrl: url }, { maxConcurrent: 3, localMaxConcurrent: 1 });
    assert.equal(target.limit, 1);
    return queue.enqueue(id, 3, report => { calls.push(id); return run(report); }, noop, undefined, target);
  };
  const one = submit("one", async () => { throw { status: 429 }; });
  const two = submit("two", async report => report("Too many requests"), "http://localhost:8080/v1?x=1");
  const three = submit("three", async () => {});
  await assert.rejects(one.promise, { status: 429 });
  const cancel = submit("cancel", async () => {});
  assert.equal(cancel.cancel(), true);
  await cancel.promise;
  await submit("other", async () => {}, "http://localhost:8081/v1").promise;
  t.mock.timers.tick(999);
  assert.deepEqual(calls, ["one", "other"]);
  t.mock.timers.tick(1);
  await two.promise;
  t.mock.timers.tick(1999);
  assert.deepEqual(calls, ["one", "other", "two"]);
  t.mock.timers.tick(1);
  await three.promise;
  assert.deepEqual(calls, ["one", "other", "two", "three"]);
});

test("runs FIFO with a per-parent concurrency limit and drains after completion", async () => {
  const queue = new SubagentQueue();
  const events = [];
  let release;
  const first = queue.enqueue("parent", 1, () => new Promise((resolve) => { release = () => resolve("first"); }), (state) => events.push(["first", state]));
  const second = queue.enqueue("parent", 1, async () => "second", (state) => events.push(["second", state]));
  assert.deepEqual(events, [["first", "queued"], ["first", "running"], ["second", "queued"]]);
  release();
  assert.equal(await first.promise, "first");
  assert.equal(await second.promise, "second");
  assert.deepEqual(events, [
    ["first", "queued"], ["first", "running"], ["second", "queued"], ["second", "running"],
  ]);
});

test("cancels queued work without starting it", async () => {
  const queue = new SubagentQueue();
  let release;
  const first = queue.enqueue("parent", 1, () => new Promise((resolve) => { release = resolve; }), () => {});
  let started = false;
  let cancelled = false;
  const second = queue.enqueue("parent", 1, async () => { started = true; return "bad"; }, () => {}, () => { cancelled = true; });
  assert.equal(second.cancel(), true);
  assert.equal(cancelled, true);
  release();
  await first.promise;
  assert.equal(await second.promise, undefined);
  assert.equal(started, false);
});
