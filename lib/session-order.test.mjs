import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { orderSessionFamilies, isPinnedFamily, sessionFamilyActivity } =
  await jiti.import("./session-order.ts");

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString();

function family(id, modifiedMinutes, extra = {}) {
  return {
    root: {
      path: `/sessions/${id}.jsonl`,
      id,
      cwd: "/pool",
      created: at(0),
      modified: at(modifiedMinutes),
      messageCount: 1,
      firstMessage: id,
    },
    subagents: extra.subagents ?? [],
    latestModified: extra.latestModified ?? at(modifiedMinutes),
  };
}

const ids = (result) => result.families.map((entry) => entry.root.id);

test("pinned families always come first, even when an unpinned one is newer", () => {
  const result = orderSessionFamilies(
    [family("old-pinned", 1), family("fresh-unpinned", 100)],
    { pinnedIds: ["old-pinned"] },
  );
  assert.deepEqual(ids(result), ["old-pinned", "fresh-unpinned"]);
  assert.equal(result.pinnedCount, 1);
});

test("pinned group is ordered by recency, not by pin order", () => {
  // Pinned in this order: a, b, c - but c was used most recently.
  const result = orderSessionFamilies(
    [family("a", 1), family("b", 30), family("c", 60)],
    { pinnedIds: ["a", "b", "c"] },
  );
  assert.deepEqual(ids(result), ["c", "b", "a"]);
  assert.equal(result.pinnedCount, 3);
});

test("a completion jumps to the head of its own group", () => {
  const result = orderSessionFamilies(
    [family("top", 90), family("stale", 1), family("fresh", 5)],
    {
      pinnedIds: ["stale", "top"],
      completedAt: { stale: T0 + 200 * 60_000 },
    },
  );
  // stale was pinned last but just completed: head of the pinned group.
  assert.deepEqual(ids(result), ["stale", "top", "fresh"]);
});

test("selecting a row is not an event: only disk activity orders it", () => {
  // There is no hop-on-click input at all. Opening `idle` leaves it where its
  // JSONL puts it, and the pinned group still sits above the unpinned one.
  const result = orderSessionFamilies(
    [family("idle-pinned", 1), family("newest", 500)],
    { pinnedIds: ["idle-pinned"] },
  );
  assert.deepEqual(ids(result), ["idle-pinned", "newest"]);
});

test("starting a run lifts the family to the head of its group", () => {
  const result = orderSessionFamilies(
    [family("boring", 500), family("just-started", 1)],
    { pinnedIds: [], runStartedAt: new Map([["just-started", T0 + 900 * 60_000]]) },
  );
  assert.deepEqual(ids(result), ["just-started", "boring"]);
});

test("a running family keeps the moment its run started, not its streaming mtime", () => {
  const running = family("running", 999);
  const startedAt = new Map([["running", T0 + 10 * 60_000]]);
  const result = orderSessionFamilies(
    [running, family("settled", 100)],
    { pinnedIds: [], runStartedAt: startedAt },
  );
  // The frozen start time beats the 999-minute mtime, and only that one value is
  // used: writes during the run cannot shuffle the row.
  assert.deepEqual(ids(result), ["settled", "running"]);
});

test("a run start is beaten by a later completion in another family", () => {
  const result = orderSessionFamilies(
    [family("running", 1), family("done", 1)],
    {
      pinnedIds: [],
      runStartedAt: new Map([["running", T0 + 10 * 60_000]]),
      completedAt: { done: T0 + 20 * 60_000 },
    },
  );
  assert.deepEqual(ids(result), ["done", "running"]);
});

test("a fork of a pinned session stays pinned", () => {
  const child = {
    ...family("child", 10).root,
    relation: { kind: "subagent", parentSessionId: "fork-root", profile: "p", description: "d", status: "completed" },
  };
  const withChild = {
    ...family("fork-root", 10),
    subagents: [child],
  };
  const pinnedByChild = orderSessionFamilies([withChild, family("other", 5)], {
    pinnedIds: ["child"],
  });
  assert.deepEqual(ids(pinnedByChild), ["fork-root", "other"]);
  assert.equal(pinnedByChild.pinnedCount, 1);
  assert.equal(isPinnedFamily(withChild, ["child"]), true);

  const notPinned = orderSessionFamilies([withChild, family("other", 5)], {
    pinnedIds: ["unrelated"],
  });
  assert.equal(notPinned.pinnedCount, 0);
});

test("equal activity keeps a deterministic order", () => {
  assert.deepEqual(
    ids(orderSessionFamilies([family("beta", 10), family("alpha", 10)], { pinnedIds: ["beta", "alpha"] })),
    ["beta", "alpha"], // pin rank disambiguates (pinned most recently = rank 0)
  );
  assert.deepEqual(
    ids(orderSessionFamilies([family("beta", 10), family("alpha", 10)], { pinnedIds: [] })),
    ["alpha", "beta"],
  );
});

test("activity is the newest of disk and completion over every member", () => {
  const fam = family("root", 1, {
    latestModified: at(50),
    subagents: [{ ...family("child", 1).root, modified: at(1) }],
  });
  assert.equal(sessionFamilyActivity(fam, {}), T0 + 50 * 60_000);
  assert.equal(
    sessionFamilyActivity(fam, { completedAt: { child: T0 + 80 * 60_000 } }),
    T0 + 80 * 60_000,
  );
});
