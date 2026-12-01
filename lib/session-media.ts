/**
 * Durable copies of images a transcript points at, plus their thumbnails.
 *
 * A conclusion usually references an absolute path the agent wrote, often under
 * a scratch directory (`/tmp/...`). That path is not a filesystem root, so the
 * browser's `<img>` request is refused, and the file itself is temporary. The
 * moment a chat message renders such an image we copy it once and serve the copy
 * from a route that does not depend on `/api/files` roots.
 *
 * Where: beside the session store, `<PI_WEB_SESSIONS_ROOT>/<admin>/pi-media/`,
 * not inside the warehouse. The warehouse is NFS here (the lab start script
 * refuses a sessions root under it for the same reason) and a 48 MB figure copy
 * on NFS is a stall on every render.
 *
 * Layout:
 *   <admin>/pi-media/<sessionId>/<hash>-<name>   durable snapshot
 *   <admin>/pi-thumbs/<hash>.webp               resized preview cache
 *
 * Snapshots are idempotent (keyed by the source path, reused while its size is
 * unchanged) and die with their session: `DELETE /api/sessions/[id]` calls
 * `deleteSessionMedia()`, and `pruneSessionMedia()` sweeps leftovers.
 */

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isValidSessionId } from "./session-file-references-core";
import { sanitizeWebAdmin, sessionsStoreRoot } from "./web-admin-scope";

/** Bigger than any screenshot we expect to show inline; the copy is a preview aid. */
const MAX_SNAPSHOT_BYTES = 48 * 1024 * 1024;

/** Orphaned media survives this long before a sweep removes it. */
export const MEDIA_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

const IMAGE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".avif", ".tif", ".tiff", ".ico",
]);

/** `<PI_WEB_MEDIA_ROOT | PI_WEB_SESSIONS_ROOT>/<admin>`; both media folders live here. */
export function mediaAdminRoot(admin: string): string {
  const name = sanitizeWebAdmin(admin);
  if (!name) return "";
  const explicit = String(process.env.PI_WEB_MEDIA_ROOT || "").trim();
  if (explicit) return join(resolve(explicit), name);
  const sessions = sessionsStoreRoot();
  return sessions ? join(sessions, name) : "";
}

export function sessionMediaRoot(admin: string): string {
  const root = mediaAdminRoot(admin);
  return root ? join(root, "pi-media") : "";
}

export function thumbCacheRoot(admin: string): string {
  const root = mediaAdminRoot(admin);
  return root ? join(root, "pi-thumbs") : "";
}

export function sessionMediaDir(admin: string, sessionId: string): string {
  const root = sessionMediaRoot(admin);
  if (!root || !isValidSessionId(sessionId)) return "";
  return join(root, sessionId);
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
  const dir = sessionMediaDir(admin, sessionId || "");
  if (!mediaAdminRoot(admin)) return { ok: false, reason: "no-admin" };
  if (!dir) return { ok: false, reason: "bad-session" };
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

/**
 * Resolve a served snapshot. `path` comes from the browser, so it is confined
 * to this admin's media root by a resolved-prefix check, never by string match.
 */
export function resolveSnapshotPath(admin: string, requested: string): string | null {
  const root = sessionMediaRoot(admin);
  if (!root) return null;
  const target = String(requested || "").trim();
  if (!target || target.length > 4096 || !isAbsolute(target)) return null;
  const base = resolve(root);
  const candidate = resolve(target);
  const rel = relative(base, candidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  if (rel.split(sep).some((part) => part === "..")) return null;
  return candidate;
}

/** Remove the media of deleted sessions. Best effort: a miss is not an error. */
export function deleteSessionMedia(admin: string, sessionIds: Iterable<string>): number {
  const root = sessionMediaRoot(admin);
  if (!root) return 0;
  let removed = 0;
  for (const id of sessionIds) {
    const dir = sessionMediaDir(admin, id);
    if (!dir || !existsSync(dir)) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch {
      // A locked or already-removed directory is not worth failing a delete.
    }
  }
  return removed;
}

export interface PruneResult {
  sessions: number;
  bytes: number;
}

/**
 * Sweep media whose session no longer exists, and only after the copy has been
 * idle for `retentionMs`. The age check is the guard: a session list that came
 * back partial must never cost someone their figures.
 */
export function pruneSessionMedia(
  admin: string,
  liveSessionIds: ReadonlySet<string>,
  { now = Date.now(), retentionMs = MEDIA_RETENTION_MS }: { now?: number; retentionMs?: number } = {},
): PruneResult {
  const root = sessionMediaRoot(admin);
  if (!root) return { sessions: 0, bytes: 0 };
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return { sessions: 0, bytes: 0 };
  }
  let sessions = 0;
  let bytes = 0;
  for (const name of entries) {
    if (liveSessionIds.has(name) || !isValidSessionId(name)) continue;
    const dir = join(root, name);
    let newest = 0;
    let size = 0;
    try {
      for (const file of readdirSync(dir)) {
        const stat = statSync(join(dir, file), { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        size += stat.size;
        newest = Math.max(newest, stat.mtimeMs);
      }
    } catch {
      continue;
    }
    if (newest && now - newest < retentionMs) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      sessions += 1;
      bytes += size;
    } catch {
      // leave it for the next sweep
    }
  }
  return { sessions, bytes };
}
