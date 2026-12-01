import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const pool = mkdtempSync(join(tmpdir(), "pi-web-session-media-"));
process.env.ANNOTATION_WORKSPACE_ROOT = pool;
delete process.env.PI_WEB_OPEN_FOLDER;

const { snapshotSessionImage, sessionMediaRoot, isSnapshotImagePath } =
  await createJiti(import.meta.url, { interopDefault: true, moduleCache: false }).import("./session-media.ts");

test.after(() => rmSync(pool, { recursive: true, force: true }));

const SESSION = "01a21c49-36cf-7616-a2e3-e3ce9d251d6a";

function scratchImage(name = "viz.png", bytes = 128) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-scratch-"));
  const file = join(dir, name);
  writeFileSync(file, Buffer.alloc(bytes, 7));
  return file;
}

test("copies an image into the admin's media folder and dedupes a second call", () => {
  const source = scratchImage();
  const first = snapshotSessionImage(source, SESSION, "huyufei");
  assert.equal(first.ok, true);
  assert.equal(first.deduped, false);
  assert.equal(first.bytes, 128);
  assert.equal(sessionMediaRoot("huyufei"), join(pool, ".agent", "pi-web", "session-media", "huyufei"));
  assert.ok(first.path.startsWith(sessionMediaRoot("huyufei")));
  assert.ok(first.path.endsWith("viz.png"));

  const second = snapshotSessionImage(source, SESSION, "huyufei");
  assert.equal(second.ok, true);
  assert.equal(second.deduped, true);
  assert.equal(second.path, first.path);
});

test("the copy is keyed by source path so two files of the same name do not collide", () => {
  const a = scratchImage("same.png", 10);
  const b = scratchImage("same.png", 20);
  const ra = snapshotSessionImage(a, SESSION, "huyufei");
  const rb = snapshotSessionImage(b, SESSION, "huyufei");
  assert.equal(ra.ok && rb.ok, true);
  assert.notEqual(ra.path, rb.path);
});

test("refuses what it must: bad session, non-image, missing file, no admin", () => {
  const source = scratchImage();
  assert.equal(snapshotSessionImage(source, "not-a-uuid", "huyufei").reason, "bad-session");
  assert.equal(snapshotSessionImage(source, null, "huyufei").reason, "bad-session");
  assert.equal(snapshotSessionImage(join(scratchImage(), "..", "nope.txt"), SESSION, "huyufei").reason, "not-image");
  assert.equal(snapshotSessionImage("/tmp/definitely-missing-xyz.png", SESSION, "huyufei").reason, "missing");
  assert.equal(snapshotSessionImage(source, SESSION, "").reason, "no-admin");
});

test("only image extensions are eligible, and odd names cannot escape the folder", () => {
  assert.equal(isSnapshotImagePath("/a/b.PNG"), true);
  assert.equal(isSnapshotImagePath("/a/b.jpeg"), true);
  assert.equal(isSnapshotImagePath("/a/b.txt"), false);
  assert.equal(isSnapshotImagePath(""), false);

  const dir = mkdtempSync(join(tmpdir(), "pi-web-scratch-"));
  const odd = join(dir, "pass wd$! 中文.png");
  writeFileSync(odd, Buffer.alloc(4, 1));
  const result = snapshotSessionImage(odd, SESSION, "huyufei");
  assert.equal(result.ok, true);
  assert.ok(result.path.startsWith(sessionMediaRoot("huyufei")));
  const stored = result.path.split("/").pop();
  assert.match(stored, /^[0-9a-f]{16}-[A-Za-z0-9._-]+$/);
  rmSync(dir, { recursive: true, force: true });
});
