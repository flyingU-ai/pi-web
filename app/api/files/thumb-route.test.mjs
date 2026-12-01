import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./[...path]/route.ts", import.meta.url), "utf8");

test("thumb is a first-class request type, not a preview flag", () => {
  assert.match(source, /const FILE_REQUEST_TYPES = \[[^\]]*"thumb"\]/);
  assert.match(source, /if \(type === "thumb"\) \{/);
});

test("a thumbnail request never serves a non-image or a directory", () => {
  const start = source.indexOf('if (type === "thumb") {');
  assert.notEqual(start, -1);
  const block = source.slice(start, start + 1600);
  assert.match(block, /if \(!stat\?\.isFile\(\)\)/);
  assert.match(block, /if \(!getImageMime\(filePath\)\)/);
  // Width comes from `?w=` through the shared clamp, so `w=999999` cannot be a
  // memory lever.
  assert.match(block, /normalizeThumbWidth\(request\.nextUrl\.searchParams\.get\("w"\)\)/);
  assert.match(block, /thumbCacheRoot\(admin\)/);
});

test("thumbnails are cacheable, unlike the read path", () => {
  const start = source.indexOf('if (type === "thumb") {');
  const block = source.slice(start, start + 1600);
  // Keyed by path + mtime + size + width, so a day of immutability is honest.
  assert.match(block, /Cache-Control": "private, max-age=86400, immutable"/);
  // Any resize failure falls back to the original bytes (with the size cap).
  assert.match(block, /if \(thumbnail\) \{/);
  assert.match(block, /Image too large \(>10MB\)/);
});
