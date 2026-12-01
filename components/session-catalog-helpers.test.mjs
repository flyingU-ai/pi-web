import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { mergeCatalogRow, mergeSessionCatalog } = await jiti.import("./session-catalog-helpers.ts");

function row(overrides = {}) {
  return {
    path: "/s.jsonl", id: "s1", cwd: "/p", created: "2026-01-01", modified: "2026-01-02",
    messageCount: 0, firstMessage: "", transient: false, ...overrides,
  };
}

test("a hydrated row clears the pending marker the first paint set", () => {
  // The catalogue omits detailsPending once details arrive, so a plain spread
  // would leave the selected session marked pending forever.
  const pending = row({ detailsPending: true, messageCount: 0, firstMessage: "" });
  const hydrated = row({ messageCount: 12, firstMessage: "real first message" });
  const merged = mergeCatalogRow(pending, hydrated);
  assert.equal(merged.detailsPending, undefined);
  assert.equal(merged.messageCount, 12);
  assert.equal(merged.firstMessage, "real first message");
});

test("dropped optional keys are cleared, not inherited", () => {
  const current = row({
    relation: { kind: "fork" },
    branch: "feature/x",
    isWorktree: true,
  });
  const merged = mergeCatalogRow(current, row());
  assert.equal(merged.relation, undefined);
  assert.equal(merged.branch, undefined);
  assert.equal(merged.isWorktree, undefined);
});

test("a locally applied title survives until the catalogue carries it", () => {
  // AppShell writes an auto-generated name onto the selected session before the
  // next listing has picked it up off disk.
  const named = row({ name: "auto-generated title" });
  const merged = mergeCatalogRow(named, row());
  assert.equal(merged.name, "auto-generated title");
  // ...and the catalogue wins once it does carry one.
  assert.equal(mergeCatalogRow(named, row({ name: "renamed on disk" })).name, "renamed on disk");
});

test("a pending catalogue row does not wipe a known title or first message", () => {
  const current = row({ name: "kept title", firstMessage: "kept first", messageCount: 4 });
  const pending = row({ detailsPending: true, firstMessage: "", messageCount: 0 });
  const merged = mergeCatalogRow(current, pending);
  assert.equal(merged.name, "kept title");
  assert.equal(merged.firstMessage, "kept first");
  assert.equal(merged.messageCount, 4);
  assert.equal(merged.detailsPending, true);
});

test("mergeSessionCatalog only overlays matching ids", () => {
  const current = [
    row({ id: "a", name: "A", firstMessage: "alpha" }),
    row({ id: "b", name: "B", firstMessage: "beta" }),
  ];
  const incoming = [
    row({ id: "a", detailsPending: true, firstMessage: "", messageCount: 0 }),
    row({ id: "c", firstMessage: "fresh" }),
  ];
  const merged = mergeSessionCatalog(current, incoming);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, "a");
  assert.equal(merged[0].name, "A");
  assert.equal(merged[0].firstMessage, "alpha");
  assert.equal(merged[1].id, "c");
  assert.equal(merged[1].firstMessage, "fresh");
});

test("values the catalogue does carry always win", () => {
  const merged = mergeCatalogRow(row({ modified: "2026-01-02", messageCount: 1 }), row({ modified: "2026-06-01", messageCount: 99, relation: { kind: "subagent", parentSessionId: "p1" } }));
  assert.equal(merged.modified, "2026-06-01");
  assert.equal(merged.messageCount, 99);
  assert.deepEqual(merged.relation, { kind: "subagent", parentSessionId: "p1" });
});
