/**
 * User-defined project folders for the sidebar.
 *
 * Sessions are created with a working directory, but one working directory can
 * hold several unrelated projects (the DatePool root is the main example). A
 * folder lets a person file a session under a named project while keeping its
 * original cwd. Unfiled sessions still appear in an automatic workspace group.
 */

export interface SessionFolder {
  id: string;
  name: string;
  /** Working directory used by "+ new session" while this folder is active. */
  cwd: string;
  /** Stable creation time, used to order empty folders. */
  createdAt?: number;
}

export const MAX_FOLDERS = 60;
export const MAX_FOLDER_NAME = 80;
export const MAX_FOLDER_CWD = 500;
export const MAX_FOLDER_ASSIGNMENTS = 5000;

function cleanText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function normalizeFolders(raw: unknown): SessionFolder[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionFolder[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = cleanText(row.id, 100);
    const name = cleanText(row.name, MAX_FOLDER_NAME);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const folder: SessionFolder = {
      id,
      name,
      cwd: cleanText(row.cwd, MAX_FOLDER_CWD),
    };
    if (typeof row.createdAt === "number" && Number.isFinite(row.createdAt) && row.createdAt > 0) {
      folder.createdAt = Math.trunc(row.createdAt);
    }
    out.push(folder);
    if (out.length >= MAX_FOLDERS) break;
  }
  return out;
}

export function normalizeFolderAssignments(
  raw: unknown,
  folders: readonly SessionFolder[],
): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const folderIds = new Set(folders.map((folder) => folder.id));
  const out: Record<string, string> = {};
  let count = 0;
  for (const [rawSession, rawFolder] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_FOLDER_ASSIGNMENTS) break;
    const sessionId = cleanText(rawSession, 200);
    const folderId = cleanText(rawFolder, 100);
    if (!sessionId || !folderId || !folderIds.has(folderId)) continue;
    out[sessionId] = folderId;
    count += 1;
  }
  return out;
}

export function folderIdForSession(
  assignments: Readonly<Record<string, string>>,
  sessionId: string | null | undefined,
): string | null {
  if (!sessionId) return null;
  return assignments[sessionId] ?? null;
}

export function folderIdForIds(
  assignments: Readonly<Record<string, string>>,
  ids: readonly string[],
): string | null {
  for (const id of ids) {
    const folderId = assignments[id];
    if (folderId) return folderId;
  }
  return null;
}

/** Move a session to a folder (or back to automatic workspace grouping with null). */
export function assignSessionFolder(
  assignments: Readonly<Record<string, string>>,
  sessionId: string,
  folderId: string | null,
): Record<string, string> {
  const next = { ...assignments };
  if (!folderId) {
    delete next[sessionId];
    return next;
  }
  next[sessionId] = folderId;
  return next;
}

/** Basename for a POSIX or Windows path; trailing separators are ignored. */
export function projectNameFromPath(path: string): string {
  const cleaned = String(path || "").replace(/[\\/]+$/, "");
  if (!cleaned) return "/";
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

export function makeFolderId(now = Date.now(), random = Math.random()): string {
  const suffix = Math.floor(random * 0xffffffff).toString(36);
  return `f-${now.toString(36)}-${suffix}`;
}
