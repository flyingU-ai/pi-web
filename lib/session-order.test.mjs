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

test("opening a session (lastUsedAt) moves it up inside its group only", () => {
  const result = orderSessionFamilies(
    [family("idle-pinned", 1), family("newest", 500)],
    {
      pinnedIds: ["idle-pinned"],
      lastUsedAt: { "idle-pinned": T0 + 900 * 60_000 },
    },
  );
  assert.deepEqual(ids(result), ["idle-pinned", "newest"]);
});

test("a running family keeps the activity it had when the run started", () => {
  const running = family("running", 999);
  const frozen = new Map([["running", T0 + 10 * 60_000]]);
  const result = orderSessionFamilies(
    [running, family("settled", 100)],
    { pinnedIds: [], frozenActivity: frozen },
  );
  // Without the freeze the streaming mtime would push it above "settled".
  assert.deepEqual(ids(result), ["settled", "running"]);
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

test("activity is the newest of disk, open, and completion over every member", () => {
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
