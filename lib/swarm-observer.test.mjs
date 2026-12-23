import assert from "node:assert/strict";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { describe, test } from "node:test";
import { observe413 } from "./swarm-observer.ts";

const HOME = "/fixture/admin/home";
const NOW = 1_798_028_768_125;
const EMPTY = { available: false, status: "UNKNOWN", observedAt: 0, counts: {}, alerts: [], total: 0 };
const DIRS = [HOME, "/proc/self/fd/10/agentSMark-astra", "/proc/self/fd/11/media", "/proc/self/fd/12/prod413"];
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// No disk fixtures. Record operations outside the observer's error handling, including
// flags and descriptor cleanup, and simulate changes between lstat, open and read.
function fixture(t, status = "RUNNING") {
  const f = {
    health: { at: NOW / 1000, pid: 42, lock_pid: 42, status, alerts: [] },
    progress: { pid: 42, status, items: { 1: "VISUAL", 3: "VERIFIED" }, counts: { VISUAL: 1, VERIFIED: 1 } },
    reads: [],
    observe: (now = NOW) => observe413(HOME, now),
  };
  let handles = 0;
  const errors = [];
  const handle = fd => {
    handles++;
    return { fd, close: async () => { handles--; } };
  };
  function entry(path) {
    const key = /^\/proc\/self\/fd\/13\/(health|progress)\.json$/.exec(path)?.[1];
    if (!key) errors.push(path); // In particular, alerts.jsonl is not a current status source.
    const value = f[key];
    if (value === undefined) throw Object.assign(new Error("absent"), { code: "ENOENT" });
    const data = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
    const stat = { isFile: () => true, nlink: 1, size: data.length, mtimeMs: NOW };
    return { key, data, stat };
  }
  t.mock.method(fs, "lstat", async path => {
    const { key, stat } = entry(path);
    return { ...stat, ...f[key + "Entry"] };
  });
  t.mock.method(fs, "open", async (path, flags) => {
    const index = DIRS.indexOf(path);
    const expected = index === -1 ? READ : READ | constants.O_DIRECTORY;
    if (flags !== expected) errors.push({ path, flags });
    if (path === f.symlink) throw Object.assign(new Error("link"), { code: "ELOOP" });
    if (index !== -1) return handle(10 + index);
    const { key, data, stat } = entry(path);
    let read = false;
    return {
      ...handle(14),
      stat: async () => ({ ...stat, ...f[key + (read ? "After" : "Opened")] }),
      async read(buffer, offset, length, position) {
        f.reads.push(key);
        if (length > 65536 || position !== 0) errors.push({ length, position });
        read = true;
        return { buffer, bytesRead: data.copy(buffer, offset, position, length) };
      },
    };
  });
  t.after(() => {
    assert.deepEqual(errors, []);
    assert.equal(handles, 0);
  });
  return f;
}

describe("observe413", { skip: process.platform !== "linux" }, () => {
  test("takes newer progress counts, converts seconds and warns without blocking", async t => {
    const f = fixture(t);
    f.health.counts = { PENDING: 413 };
    f.health.active = { 1: { stage: "/private/stage" } };
    f.progress.items[2] = "PROOF_MISMATCH";
    f.progress.counts.PROOF_MISMATCH = 1;
    assert.deepEqual(await f.observe(), {
      available: true, status: "RUNNING", observedAt: NOW,
      counts: { VISUAL: 1, VERIFIED: 1, PROOF_MISMATCH: 1 }, alerts: ["PROOF_MISMATCH"], total: 3,
    });
    assert.deepEqual(f.reads, ["health", "progress"]);
  });

  test("does not replay a previous process's BLOCKED or EXITED after restart", async t => {
    const f = fixture(t, "BLOCKED");
    f.health.alerts = ["BLOCKED", "EXITED"];
    f.health.lock_pid = null;
    const blocked = await f.observe();
    assert.equal(blocked.status, "BLOCKED");
    assert.deepEqual(blocked.alerts, ["BLOCKED", "EXITED"]);
    f.progress.pid = 43;
    f.progress.status = "PREFLIGHT";
    const between = await f.observe();
    assert.equal(between.status, "UNKNOWN");
    assert.deepEqual(between.alerts, ["PID_MISMATCH"]);
    Object.assign(f.health, { pid: 43, lock_pid: 43, alerts: [], status: "PREFLIGHT" });
    for (const phase of ["PREFLIGHT", "RECOVERING", "RUNNING"]) {
      f.progress.status = phase;
      const sample = await f.observe();
      assert.equal(sample.status, phase);
      assert.deepEqual(sample.alerts, []);
      f.health.status = phase;
    }
  });

  test("a late heartbeat is not a current stall; old progress alone is not a stall either", async t => {
    const f = fixture(t);
    f.health.progress_age_s = 1200;
    assert.equal((await f.observe()).status, "RUNNING");
    f.health.alerts = ["STALLED", "ITEM_STALLED:1"];
    const stalled = await f.observe(NOW + 59_999);
    assert.equal(stalled.status, "STALLED");
    assert.deepEqual(stalled.alerts, ["STALLED", "ITEM_STALLED"]);
    const stale = await f.observe(NOW + 60_000);
    assert.equal(stale.status, "STALE");
    assert.deepEqual(stale.alerts, []);
  });

  test("lock failure, unexpected exit and finished with review are distinct", async t => {
    const f = fixture(t);
    f.health.lock_pid = null;
    f.health.alerts = ["LOCK_UNKNOWN"];
    assert.equal((await f.observe()).status, "UNKNOWN");
    f.health.alerts = ["EXITED"];
    assert.equal((await f.observe()).status, "EXITED");
    f.health.status = f.progress.status = "FINISHED_WITH_REVIEW";
    f.progress.items = { 1: "NEEDS_REVIEW", 3: "VERIFIED" };
    f.progress.counts = { NEEDS_REVIEW: 1, VERIFIED: 1 };
    for (const time of [NOW, NOW + 600_000]) {
      const sample = await f.observe(time);
      assert.equal(sample.status, "FINISHED_WITH_REVIEW");
      assert.deepEqual(sample.alerts, []);
    }
  });

  test("bounds alerts to fixed codes and drops resolved item stalls, ids and arbitrary text", async t => {
    const f = fixture(t);
    f.health.alerts = ["ITEM_STALLED:3", "ITEM_STALLED:1/path", "BLOCKED", null, "__proto__",
      "PROOF_MISMATCH", "HIGH_REJECTION", "ITEM_READ_ERROR", { code: "EXITED" }, "/private"];
    assert.deepEqual((await f.observe()).alerts, ["ITEM_READ_ERROR", "HIGH_REJECTION"]);
    f.health.alerts.push(...Array(2000).fill("ITEM_STALLED:1"));
    const warning = await f.observe();
    assert.equal(warning.status, "RUNNING");
    assert.deepEqual(warning.alerts, ["ITEM_READ_ERROR", "HIGH_REJECTION", "ITEM_STALLED"]);
  });

  test("malformed or unknown data never becomes a status, count key or diagnostic", async t => {
    const f = fixture(t);
    const valid = f.progress;
    for (const bad of ["{ /private", [], null, { ...valid, status: "/private" },
      { ...valid, items: { 1: "constructor" } }, { ...valid, counts: { VERIFIED: -1 } },
      { ...valid, items: Object.fromEntries(Array.from({ length: 414 }, (_, i) => [i, "VERIFIED"])), counts: undefined }]) {
      f.progress = bad;
      assert.deepEqual(await f.observe(), { ...EMPTY, available: true, observedAt: NOW, alerts: ["PROGRESS_INVALID"] });
    }
    f.progress = valid;
    for (const at of [null, -1, "1", NOW, (NOW + 60_000) / 1000]) {
      f.health.at = at;
      assert.equal((await f.observe()).status, "UNKNOWN");
    }
  });

  test("absent task, missing progress and missing health", async t => {
    const f = fixture(t);
    const progress = f.progress;
    delete f.progress;
    assert.deepEqual((await f.observe()).alerts, ["PROGRESS_MISSING"]);
    delete f.health;
    assert.deepEqual(await f.observe(), EMPTY);
    f.progress = progress;
    assert.equal((await f.observe()).status, "UNKNOWN");
  });

  test("refuses non-root inputs and never descends through a directory link", async t => {
    const f = fixture(t);
    for (const home of ["", ".", "/", "../home", `${HOME}/../other`]) assert.deepEqual(await observe413(home), EMPTY);
    for (const path of DIRS) {
      f.symlink = path;
      assert.deepEqual(await f.observe(), EMPTY);
    }
    assert.deepEqual(f.reads, []);
  });

  test("rejects links, non-files and oversize files before reading, including swaps at open", async t => {
    const f = fixture(t);
    for (const stage of ["Entry", "Opened"]) {
      for (const bad of [{ nlink: 2 }, { isFile: () => false }, { size: 65_537 }]) {
        f["progress" + stage] = bad;
        assert.deepEqual((await f.observe()).alerts, ["PROGRESS_INVALID"]);
      }
      delete f["progress" + stage];
    }
    f.symlink = "/proc/self/fd/13/progress.json";
    assert.deepEqual((await f.observe()).alerts, ["PROGRESS_INVALID"]);
    assert.ok(!f.reads.includes("progress"));
  });

  test("rejects mutation during a bounded read", async t => {
    const f = fixture(t);
    for (const change of [{ size: 1e9 }, { nlink: 2 }, { mtimeMs: NOW + 1 }]) {
      f.healthAfter = change;
      const sample = await f.observe();
      assert.equal(sample.status, "UNKNOWN");
      assert.equal(sample.observedAt, 0);
    }
  });
});
