import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { isResizableImage, normalizeThumbWidth, renderThumbnail, MAX_THUMB_WIDTH } =
  await jiti.import("./image-thumb.ts");

const dir = mkdtempSync(join(tmpdir(), "pi-web-thumb-"));
const cache = join(dir, "cache");
test.after(() => rmSync(dir, { recursive: true, force: true }));

async function png(name, width, height) {
  const sharp = (await import("sharp")).default;
  const file = join(dir, name);
  await sharp({ create: { width, height, channels: 3, background: { r: 12, g: 70, b: 140 } } })
    .png()
    .toFile(file);
  return file;
}

test("requested widths snap to a known step, never above the maximum", () => {
  assert.equal(normalizeThumbWidth("400"), 800);
  assert.equal(normalizeThumbWidth("800"), 800);
  assert.equal(normalizeThumbWidth("1601"), 2400);
  assert.equal(normalizeThumbWidth("99999"), MAX_THUMB_WIDTH);
  assert.equal(normalizeThumbWidth("0"), MAX_THUMB_WIDTH);
  assert.equal(normalizeThumbWidth("-5"), MAX_THUMB_WIDTH);
  assert.equal(normalizeThumbWidth("abc"), MAX_THUMB_WIDTH);
  assert.equal(normalizeThumbWidth(null), MAX_THUMB_WIDTH);
});

test("only raster formats sharp may rewrite are resizable", () => {
  // A GIF would lose its animation and an SVG is vector: both are served as-is.
  assert.equal(isResizableImage("/a/plot.png"), true);
  assert.equal(isResizableImage("/a/plot.JPEG"), true);
  assert.equal(isResizableImage("/a/plot.webp"), true);
  assert.equal(isResizableImage("/a/plot.gif"), false);
  assert.equal(isResizableImage("/a/plot.svg"), false);
  assert.equal(isResizableImage("/a/report.pdf"), false);
  assert.equal(isResizableImage(""), false);
});

test("a large figure is downscaled, never upscaled", async () => {
  const file = await png("big.png", 4000, 3000);
  const thumb = await renderThumbnail(file, 800, cache);
  assert.equal(thumb.contentType, "image/webp");
  const meta = await (await import("sharp")).default(thumb.body).metadata();
  assert.equal(meta.width, 800);
  assert.equal(meta.height, 600);
  assert.equal(meta.format, "webp");
  assert.ok(thumb.body.length < 200_000, "a solid figure should compress far below the source");

  const small = await png("small.png", 120, 90);
  const untouched = await renderThumbnail(small, 800, cache);
  const smallMeta = await (await import("sharp")).default(untouched.body).metadata();
  assert.equal(smallMeta.width, 120, "withoutEnlargement keeps a small picture small");
});

test("the second request is served from the cache keyed by path, mtime, size and width", async () => {
  const file = await png("cached.png", 2000, 1000);
  const first = await renderThumbnail(file, 1600, cache);
  const second = await renderThumbnail(file, 1600, cache);
  assert.equal(second.cacheKey, first.cacheKey);
  assert.deepEqual(second.body, first.body);
  // A different width is a different cache entry.
  const other = await renderThumbnail(file, 320, cache);
  assert.notEqual(other.cacheKey, first.cacheKey);
});

test("formats it must not touch fall through to the caller", async () => {
  const file = join(dir, "anim.gif");
  writeFileSync(file, Buffer.alloc(16, 1));
  assert.equal(await renderThumbnail(file, 800, cache), null);
  assert.equal(await renderThumbnail(join(dir, "missing.png"), 800, cache), null);
  const empty = join(dir, "empty.png");
  writeFileSync(empty, Buffer.alloc(0));
  assert.equal(await renderThumbnail(empty, 800, cache), null);
});

test("a corrupt image degrades to the original instead of throwing", async () => {
  const file = join(dir, "truncated.png");
  writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]));
  assert.equal(await renderThumbnail(file, 800, cache), null);
});

test("an unwritable cache still returns the bytes", async () => {
  const file = await png("nocache.png", 900, 600);
  // A path under a file, not a directory: mkdir/write must fail, bytes still flow.
  const blocked = join(dir, "not-a-dir");
  writeFileSync(blocked, "x");
  const thumb = await renderThumbnail(file, 800, join(blocked, "cache"));
  assert.equal(thumb.contentType, "image/webp");
  assert.ok(thumb.body.length > 0);
});
