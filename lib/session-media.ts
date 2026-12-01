/**
 * Durable copies of images a transcript points at.
 *
 * A conclusion usually references an absolute path the agent wrote, often under
 * a scratch directory (`/tmp/...`). That path is not a filesystem root, so the
 * browser's `<img>` request is refused, and the file itself is temporary. The
 * moment a chat message renders such an image we copy it once, under this
 * admin's slice of the warehouse, and serve the copy from there.
 *
 * The copy lives beside the UI state, not inside the session directory: the
 * session scanner walks that directory and would pay for a media subtree.
 * `snapshotSessionImage()` is idempotent, keyed by the source path.
 */

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { isValidSessionId } from "./session-file-references-core";
import { sanitizeWebAdmin, warehouseRoot } from "./web-admin-scope";

/** Bigger than any screenshot we expect to show inline; the copy is a preview aid. */
const MAX_SNAPSHOT_BYTES = 48 * 1024 * 1024;

const IMAGE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".avif", ".tif", ".tiff", ".ico",
]);

export function sessionMediaRoot(admin: string): string {
  const root = warehouseRoot();
  const name = sanitizeWebAdmin(admin);
  if (!root || !name) return "";
  return join(root, ".agent", "pi-web", "session-media", name);
}

export function isSnapshotImagePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(extname(String(filePath || "")).toLowerCase());
}

function safeStem(filePath: string): string {
  const base = String(filePath || "").split(/[\\/]/).pop() || "";
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "");
  const withExt = cleaned || "image";
  return withExt.slice(-120);
}

export type SnapshotResult =
  | { ok: true; path: string; bytes: number; deduped: boolean }
  | { ok: false; reason: "no-admin" | "bad-session" | "bad-path" | "not-image" | "missing" | "too-large" | "io" };

/**
 * Copy `filePath` into the media folder for `sessionId`. Reuses the previous
 * copy when the source has not changed size (ms timestamps are not stable on
 * every filesystem), so repeated renders cost one `stat`.
 */
export function snapshotSessionImage(
  filePath: string,
  sessionId: string | null,
  admin: string,
): SnapshotResult {
  const root = sessionMediaRoot(admin);
  if (!root) return { ok: false, reason: "no-admin" };
  if (!isValidSessionId(sessionId)) return { ok: false, reason: "bad-session" };
  const source = String(filePath || "").trim();
  if (!source) return { ok: false, reason: "bad-path" };
  if (!isSnapshotImagePath(source)) return { ok: false, reason: "not-image" };

  let size = 0;
  try {
    const stat = statSync(source);
    if (!stat.isFile()) return { ok: false, reason: "missing" };
    size = stat.size;
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (size > MAX_SNAPSHOT_BYTES) return { ok: false, reason: "too-large" };

  const digest = createHash("sha1").update(source).digest("hex").slice(0, 16);
  const dir = join(root, sessionId);
  const dest = join(dir, `${digest}-${safeStem(source)}`);
  try {
    const existing = statSync(dest, { throwIfNoEntry: false });
    if (existing?.isFile() && existing.size === size) {
      return { ok: true, path: dest, bytes: size, deduped: true };
    }
  } catch {
    // fall through to the copy
  }
  try {
    mkdirSync(dir, { recursive: true });
    copyFileSync(source, dest);
    return { ok: true, path: dest, bytes: size, deduped: false };
  } catch {
    return { ok: false, reason: "io" };
  }
}
