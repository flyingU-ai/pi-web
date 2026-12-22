/**
 * Cross-machine UI state per login: pinned sessions, unread markers, and the
 * recency stamps the sidebar orders by.
 * Stored beside the warehouse (`.agent/pi-web/ui-state/<admin>.json`) because
 * the session root is host-local: a second machine would otherwise start blank.
 * Only the whitelisted keys exist; this is not a general key-value store.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeWebAdmin, warehouseRoot } from "./web-admin-scope";
import {
  normalizeFolderAssignments,
  normalizeFolders,
  type SessionFolder,
} from "./session-folders";

export interface UiState {
  /** `admin::projectKey` → pinned session ids, same shape as the local map. */
  pins?: Record<string, string[]>;
  unread?: string[];
  /** sessionId → ms epoch of the last run that started or finished. */
  completedAt?: Record<string, number>;
  /** User-defined project folders shown as a tree in the sidebar. */
  folders?: SessionFolder[];
  /** sessionId → folder id. Unfiled sessions fall back to their workspace. */
  folderAssignments?: Record<string, string>;
}

const MAX_IDS = 400;
const MAX_ID_LEN = 200;
const MAX_SCOPES = 40;
const MAX_TIMESTAMPS = 400;
/** Reject junk far in the future; a clock skew of days is not a sorting signal. */
const MAX_TIMESTAMP_SKEW_MS = 24 * 60 * 60 * 1000;

export function uiStateDir(): string {
  const root = warehouseRoot();
  return root ? join(root, ".agent", "pi-web", "ui-state") : "";
}

export function uiStatePath(admin: string): string {
  const dir = uiStateDir();
  const name = sanitizeWebAdmin(admin);
  if (!dir || !name) return "";
  return join(dir, `${name}.json`);
}

function cleanIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const id = typeof item === "string" ? item.trim() : "";
    if (!id || id.length > MAX_ID_LEN || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_IDS) break;
  }
  return out;
}

/** sessionId → epoch ms, bounded and sanitized so a bad client cannot grow the file. */
function cleanTimestamps(value: unknown, now = Date.now()): Record<string, number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_TIMESTAMPS) break;
    const key = rawKey.trim();
    if (!key || key.length > MAX_ID_LEN) continue;
    if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) continue;
    const ms = Math.trunc(rawValue);
    if (ms <= 0 || ms > now + MAX_TIMESTAMP_SKEW_MS) continue;
    out[key] = ms;
    count += 1;
  }
  return count ? out : undefined;
}

/** Drop anything outside the whitelist so a bad client cannot grow the file. */
export function normalizeUiState(raw: unknown): UiState {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: UiState = {};
  if (Array.isArray(rec.unread)) out.unread = cleanIds(rec.unread);
  const completedAt = cleanTimestamps(rec.completedAt);
  if (completedAt) out.completedAt = completedAt;
  const pinsRaw = rec.pins;
  if (pinsRaw && typeof pinsRaw === "object" && !Array.isArray(pinsRaw)) {
    const pins: Record<string, string[]> = {};
    for (const [scope, ids] of Object.entries(pinsRaw as Record<string, unknown>)) {
      const key = scope.trim().slice(0, MAX_ID_LEN);
      if (!key) continue;
      const clean = cleanIds(ids);
      if (clean.length) pins[key] = clean;
      if (Object.keys(pins).length >= MAX_SCOPES) break;
    }
    out.pins = pins;
  }
  const folders = normalizeFolders(rec.folders);
  if (folders.length) out.folders = folders;
  const folderAssignments = normalizeFolderAssignments(rec.folderAssignments, folders);
  if (Object.keys(folderAssignments).length) out.folderAssignments = folderAssignments;
  return out;
}

export function readUiState(admin: string): UiState {
  const file = uiStatePath(admin);
  if (!file || !existsSync(file)) return {};
  try {
    return normalizeUiState(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return {};
  }
}

export function writeUiState(admin: string, state: UiState): boolean {
  const file = uiStatePath(admin);
  if (!file) return false;
  try {
    const dir = uiStateDir();
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), "utf8");
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop one admin's recency stamps for sessions that no longer exist.
 *
 * Called when a session is deleted, not on a timer: a stamp is the only record
 * of "this row was used", so removing it early would silently reorder the list.
 * `unread` and `pins` are pruned for the same deleted ids (a pin to a deleted
 * session is dead weight the sidebar never renders).
 */
export function forgetSessionActivity(
  admin: string,
  sessionIds: Iterable<string>,
): boolean {
  const name = sanitizeWebAdmin(admin);
  const removed = new Set<string>();
  for (const id of sessionIds) {
    const key = String(id || "").trim();
    if (key && key.length <= MAX_ID_LEN) removed.add(key);
  }
  if (!name || removed.size === 0) return false;
  const file = uiStatePath(name);
  if (!file || !existsSync(file)) return false;
  const state = readUiState(name);
  let changed = false;

  for (const key of ["completedAt"] as const) {
    const map = state[key];
    if (!map) continue;
    for (const id of removed) {
      if (id in map) {
        delete map[id];
        changed = true;
      }
    }
    if (Object.keys(map).length === 0) delete state[key];
  }
  if (state.unread) {
    const next = state.unread.filter((id) => !removed.has(id));
    if (next.length !== state.unread.length) {
      state.unread = next;
      changed = true;
    }
  }
  if (state.pins) {
    for (const [scope, ids] of Object.entries(state.pins)) {
      const next = ids.filter((id) => !removed.has(id));
      if (next.length !== ids.length) {
        changed = true;
        if (next.length) state.pins[scope] = next;
        else delete state.pins[scope];
      }
    }
  }
  if (state.folderAssignments) {
    for (const id of removed) {
      if (id in state.folderAssignments) {
        delete state.folderAssignments[id];
        changed = true;
      }
    }
    if (Object.keys(state.folderAssignments).length === 0) delete state.folderAssignments;
  }
  return changed ? writeUiState(name, state) : false;
}
