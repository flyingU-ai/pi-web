import assert from "node:assert/strict";
import test from "node:test";
import {
  assignSessionFolder,
  folderIdForIds,
  makeFolderId,
  normalizeFolderAssignments,
  normalizeFolders,
  projectNameFromPath,
} from "./session-folders.ts";

test("normalizes folders and keeps only assignments to existing folders", () => {
  const folders = normalizeFolders([
    { id: " f1 ", name: " 数据转换 ", cwd: " /pool ", createdAt: 123 },
    { id: "f1", name: "duplicate", cwd: "/dup" },
    { id: "", name: "no id", cwd: "/x" },
    { id: "f2", name: "   ", cwd: "/x" },
  ]);
  assert.deepEqual(folders, [{ id: "f1", name: "数据转换", cwd: "/pool", createdAt: 123 }]);

  const assignments = normalizeFolderAssignments({
    s1: "f1",
    s2: "missing",
    "": "f1",
    s3: "",
  }, folders);
  assert.deepEqual(assignments, { s1: "f1" });
});

test("moving a session between folders or back to auto grouping updates one entry", () => {
  const moved = assignSessionFolder({ s1: "f1" }, "s1", "f2");
  assert.deepEqual(moved, { s1: "f2" });
  const removed = assignSessionFolder(moved, "s1", null);
  assert.deepEqual(removed, {});
  // Family assignment matches any member id.
  assert.equal(folderIdForIds({ child: "f2" }, ["root", "child"]), "f2");
});

test("project names and ids are derived from paths and stay unique enough", () => {
  assert.equal(projectNameFromPath("/dataset/coco_fu/AgentSMarkDatePoolv2/"), "AgentSMarkDatePoolv2");
  assert.equal(projectNameFromPath("C:\\work\\project"), "project");
  assert.equal(projectNameFromPath("/"), "/");
  const first = makeFolderId(1000, 0.1);
  const second = makeFolderId(1000, 0.2);
  assert.match(first, /^f-/);
  assert.notEqual(first, second);
});
