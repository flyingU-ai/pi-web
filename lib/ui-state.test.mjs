import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const pool = mkdtempSync(join(tmpdir(), "pi-web-ui-state-"));
process.env.ANNOTATION_WORKSPACE_ROOT = pool;
delete process.env.PI_WEB_OPEN_FOLDER;

const { forgetSessionActivity, normalizeUiState, readUiState, uiStatePath, writeUiState } =
  await createJiti(import.meta.url, { interopDefault: true, moduleCache: false }).import("./ui-state.ts");

test.after(() => rmSync(pool, { recursive: true, force: true }));

test("only the whitelisted keys survive", () => {
  const state = normalizeUiState({
    pins: { "admin::pool": ["a", "", 42, "a", "b"] },
    unread: ["u1", null, "u1", "u2"],
    completedAt: { s2: 1733011200001, bad: "x", zero: 0, tiny: -1, future: Date.now() + 400 * 24 * 3600 * 1000 },
    lastUsedAt: { s1: 1733011200000 },
    secret: "nope",
  });
  assert.deepEqual(state, {
    pins: { "admin::pool": ["a", "b"] },
    unread: ["u1", "u2"],
    completedAt: { s2: 1733011200001 },
  });
  assert.deepEqual(normalizeUiState(null), {});
  assert.deepEqual(normalizeUiState({ pins: [{ x: 1 }] }), {});
  assert.deepEqual(normalizeUiState({ completedAt: ["nope"] }), {});
  assert.deepEqual(normalizeUiState({ completedAt: {} }), {});
});

test("writes land under the warehouse and read back per admin", () => {
  assert.equal(uiStatePath("huyufei"), join(pool, ".agent", "pi-web", "ui-state", "huyufei.json"));
  assert.equal(writeUiState("huyufei", { pins: { "huyufei::pool": ["s1"] } }), true);
  assert.deepEqual(readUiState("huyufei"), { pins: { "huyufei::pool": ["s1"] } });
  assert.deepEqual(readUiState("someone-else"), {});
  // sanitizeWebAdmin turns separators into `_`, so the file stays in one dir.
  assert.equal(uiStatePath("../etc"), join(pool, ".agent", "pi-web", "ui-state", ".._etc.json"));
  assert.equal(uiStatePath(""), "");
});

test("a corrupt file falls back to empty instead of throwing", () => {
  writeFileSync(uiStatePath("broken"), "{not json", "utf8");
  assert.deepEqual(readUiState("broken"), {});
});

test("deleting a session drops its stamps, unread mark, and pin", () => {
  writeUiState("gone", {
    pins: { "gone::pool": ["dead", "alive"], "gone::other": ["dead"] },
    unread: ["dead", "alive"],
    completedAt: { dead: 1733011200000, alive: 1733011200001 },
  });
  assert.equal(forgetSessionActivity("gone", ["dead"]), true);
  // Only "dead" leaves; the pin scope that becomes empty is dropped, not kept as [].
  assert.deepEqual(readUiState("gone"), {
    pins: { "gone::pool": ["alive"] },
    unread: ["alive"],
    completedAt: { alive: 1733011200001 },
  });
  // Second call is a no-op, and a missing file is not an error.
  assert.equal(forgetSessionActivity("gone", ["dead"]), false);
  assert.equal(forgetSessionActivity("nobody", ["dead"]), false);
});

test("project folders and assignments are normalized and pruned with deleted sessions", () => {
  const state = normalizeUiState({
    folders: [
      { id: "f1", name: " 数据转换 ", cwd: "/pool", createdAt: 123 },
      { id: "f1", name: "dup", cwd: "/dup" },
      { id: "f2", name: "" },
    ],
    folderAssignments: { s1: "f1", s2: "missing", alive: "f2" },
  });
  assert.deepEqual(state, {
    folders: [{ id: "f1", name: "数据转换", cwd: "/pool", createdAt: 123 }],
    folderAssignments: { s1: "f1" },
  });
  writeUiState("folders", {
    folders: [{ id: "f1", name: "A", cwd: "/pool" }],
    folderAssignments: { dead: "f1", alive: "f1" },
  });
  assert.equal(forgetSessionActivity("folders", ["dead"]), true);
  assert.deepEqual(readUiState("folders"), {
    folders: [{ id: "f1", name: "A", cwd: "/pool" }],
    folderAssignments: { alive: "f1" },
  });
});
