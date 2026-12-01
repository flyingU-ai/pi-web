/**
 * Downscaled previews for the images a transcript renders.
 *
 * A conclusion figure is often a 4000px plot or a 20 MB PNG. `type=read` refuses
 * anything over 10 MB, and even a permitted 8 MB image costs the browser a full
 * decode per row. This module resizes once into WebP, caches by
 * (path, mtime, size, width), and lets the caller fall back to the original when
 * `sharp` is unavailable or the format must not be touched.
 *
 * `sharp` ships with Next, but it is imported lazily and every failure path
 * returns `null`: a broken binary downgrades the picture, it does not break it.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";

/** Above this a resize is not worth the memory spike; the caller streams instead. */
const MAX_THUMB_SOURCE_BYTES = 512 * 1024 * 1024;

/** Widths a caller may ask for. Anything else snaps down to the nearest step. */
const THUMB_WIDTHS = [320, 800, 1600, 2400] as const;
export const MAX_THUMB_WIDTH = THUMB_WIDTHS[THUMB_WIDTHS.length - 1];

/**
 * Formats `sharp` may rewrite. GIF keeps its animation and SVG is vector: both
 * are served as-is, so a thumbnail request cannot silently drop frames.
 */
const RESIZABLE = new Set([".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".bmp"]);

export function isResizableImage(filePath: string): boolean {
  return RESIZABLE.has(extname(String(filePath || "")).toLowerCase());
}

/** Clamp a requested width to a known step, or to the largest step. */
export function normalizeThumbWidth(raw: string | null | undefined): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return MAX_THUMB_WIDTH;
  for (const width of THUMB_WIDTHS) {
    if (parsed <= width) return width;
  }
  return MAX_THUMB_WIDTH;
}

export interface Thumbnail {
  body: Buffer;
  contentType: string;
  cacheKey: string;
}

/**
 * Resize `filePath` to `width` (never upscaling) and return WebP bytes, reading
 * the on-disk cache when the source has not changed. `null` means "serve the
 * original": unsupported format, missing sharp, unreadable or oversized source.
 */
export async function renderThumbnail(
  filePath: string,
  width: number,
  cacheDir: string,
): Promise<Thumbnail | null> {
  if (!cacheDir || !isResizableImage(filePath)) return null;
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_THUMB_SOURCE_BYTES) return null;

  const cacheKey = createHash("sha1")
    .update(`${filePath}\0${stat.mtimeMs}\0${stat.size}\0${width}`)
    .digest("hex");
  const dest = join(cacheDir, `${cacheKey}.webp`);
  try {
    const cached = readFileSync(dest);
    if (cached.length > 0) return { body: cached, contentType: "image/webp", cacheKey };
  } catch {
    // cache miss
  }

  let resized: Buffer;
  try {
    const sharpModule = await import("sharp");
    // CJS/ESM interop differs by bundler: `default` is the callable either way.
    const sharp = ((sharpModule as { default?: unknown }).default
      ?? sharpModule) as unknown as (typeof import("sharp"))["default"];
    resized = await sharp(filePath, { limitInputPixels: 268_402_689 })
      // Phone screenshots carry EXIF rotation; honour it or the figure is sideways.
      .rotate()
      .resize({ width, withoutEnlargement: true, fit: "inside" })
      .webp({ quality: 82 })
      .toBuffer();
  } catch {
    return null;
  }
  if (!resized.length) return null;
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(dest, resized);
  } catch {
    // Serve the bytes even if the cache is unwritable.
  }
  return { body: resized, contentType: "image/webp", cacheKey };
}
