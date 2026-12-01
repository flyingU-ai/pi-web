import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const pool = mkdtempSync(join(tmpdir(), "pi-web-session-media-"));
process.env.ANNOTATION_WORKSPACE_ROOT = pool;
delete process.env.PI_WEB_OPEN_FOLDER;
delete process.env.PI_WEB_SESSIONS_ROOT;
delete process.env.PI_WEB_MEDIA_ROOT;

const {
  deleteSessionMedia,
  isSnapshotImagePath,
  pruneSessionMedia,
  resolveSnapshotPath,
  sessionMediaDir,
  sessionMediaRoot,
  snapshotSessionImage,
  thumbCacheRoot,
} = await createJiti(import.meta.url, { interopDefault: true, moduleCache: false }).import("./session-media.ts");

test.after(() => rmSync(pool, { recursive: true, force: true }));

const SESSION = "01a21c49-36cf-7616-a2e3-e3ce9d251d6a";
const LEGACY = "a63f00d1b2c34d5e6f708192a3b4c5d6";
const OTHER = "01a21c49-36cf-7616-a2e3-e3ce9d251d6b";

function scratchImage(name = "viz.png", bytes = 128) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-scratch-"));
  const file = join(dir, name);
  writeFileSync(file, Buffer.alloc(bytes, 7));
  return file;
}

test("media sits beside the session store, not in the warehouse media subtree", () => {
  // `<sessions root>/<admin>/pi-media` - the sessions root is host-local here.
  assert.equal(sessionMediaRoot("huyufei"), join(pool, ".agent", "sessions", "huyufei", "pi-media"));
  assert.equal(thumbCacheRoot("huyufei"), join(pool, ".agent", "sessions", "huyufei", "pi-thumbs"));
  assert.equal(sessionMediaDir("huyufei", SESSION), join(sessionMediaRoot("huyufei"), SESSION));
  assert.equal(sessionMediaRoot(""), "");
  assert.equal(sessionMediaDir("huyufei", "nope"), "");
});

test("copies an image into the admin's media folder and dedupes a second call", () => {
  const source = scratchImage();
  const first = snapshotSessionImage(source, SESSION, "huyufei");
  assert.equal(first.ok, true);
  assert.equal(first.deduped, false);
  assert.equal(first.bytes, 128);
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

test("a legacy 32-hex session id keeps its figures", () => {
  const result = snapshotSessionImage(scratchImage("old.png"), LEGACY, "huyufei");
  assert.equal(result.ok, true);
  assert.ok(result.path.startsWith(join(sessionMediaRoot("huyufei"), LEGACY)));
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

test("serving is confined to the caller's own media folder", () => {
  const inside = snapshotSessionImage(scratchImage("serve.png"), SESSION, "huyufei");
  assert.equal(inside.ok, true);
  assert.equal(resolveSnapshotPath("huyufei", inside.path), inside.path);

  // Traversal, another admin, and a relative path are all refused.
  const escape = join(sessionMediaRoot("huyufei"), SESSION, "..", "..", "..", "secret.png");
  assert.equal(resolveSnapshotPath("huyufei", escape), null);
  assert.equal(resolveSnapshotPath("huyufei", inside.path.replace("huyufei", "someone-else")), null);
  assert.equal(resolveSnapshotPath("huyufei", "viz.png"), null);
  assert.equal(resolveSnapshotPath("huyufei", sessionMediaRoot("huyufei")), null);
  assert.equal(resolveSnapshotPath("", inside.path), null);
});

test("deleting a session removes only its own media", () => {
  const admin = "delete-admin";
  const keptSource = scratchImage("kept.png");
  const goneSource = scratchImage("gone.png");
  const kept = snapshotSessionImage(keptSource, OTHER, admin);
  assert.equal(kept.ok, true);
  const gone = snapshotSessionImage(goneSource, SESSION, admin);
  assert.equal(gone.ok, true);

  assert.equal(deleteSessionMedia(admin, [SESSION]), 1);
  assert.equal(existsSync(gone.path), false);
  assert.equal(deleteSessionMedia(admin, [SESSION, "not-an-id"]), 0);
  assert.deepEqual(readdirSync(sessionMediaRoot(admin)), [OTHER]);
  assert.equal(existsSync(kept.path), true);
});

test("pruning skips live sessions and fresh orphans, drops old orphans", () => {
  const admin = "prune-admin";
  const old = "01a21c49-36cf-7616-a2e3-e3ce9d251d7a";
  const fresh = "01a21c49-36cf-7616-a2e3-e3ce9d251d7b";
  for (const [id, name] of [[old, "old.png"], [fresh, "fresh.png"]]) {
    const result = snapshotSessionImage(scratchImage(name), id, admin);
    assert.equal(result.ok, true);
    if (id === old) {
      const stale = new Date(Date.now() - 400 * 24 * 3600 * 1000);
      utimesSync(result.path, stale, stale);
    }
  }
  const live = snapshotSessionImage(scratchImage("live.png"), OTHER, admin);
  assert.equal(live.ok, true);

  const result = pruneSessionMedia(admin, new Set([OTHER]), { retentionMs: 90 * 24 * 3600 * 1000 });
  assert.equal(result.sessions, 1);
  assert.ok(result.bytes > 0);
  assert.deepEqual(readdirSync(sessionMediaRoot(admin)).sort(), [OTHER, fresh].sort());
});

test("a partial session list cannot empty the folder on its own", () => {
  const admin = "guard-admin";
  assert.equal(snapshotSessionImage(scratchImage("g.png"), SESSION, admin).ok, true);
  // Even with an empty live set, a copy inside the retention window stays.
  const result = pruneSessionMedia(admin, new Set(), { retentionMs: 90 * 24 * 3600 * 1000 });
  assert.equal(result.sessions, 0);
  assert.equal(readdirSync(sessionMediaRoot(admin)).length, 1);
});

test("PI_WEB_MEDIA_ROOT moves the whole tree", () => {
  const explicit = mkdtempSync(join(tmpdir(), "pi-web-media-root-"));
  process.env.PI_WEB_MEDIA_ROOT = explicit;
  try {
    assert.equal(sessionMediaRoot("huyufei"), join(explicit, "huyufei", "pi-media"));
    const result = snapshotSessionImage(scratchImage("moved.png"), SESSION, "huyufei");
    assert.equal(result.ok, true);
    assert.ok(result.path.startsWith(join(explicit, "huyufei", "pi-media")));
  } finally {
    delete process.env.PI_WEB_MEDIA_ROOT;
    rmSync(explicit, { recursive: true, force: true });
  }
});

test("media folders are created lazily", () => {
  const freshAdmin = "lazy-admin";
  assert.equal(sessionMediaRoot(freshAdmin).startsWith(pool), true);
  mkdirSync(pool, { recursive: true });
  assert.equal(snapshotSessionImage(scratchImage("lazy.png"), SESSION, freshAdmin).ok, true);
});
