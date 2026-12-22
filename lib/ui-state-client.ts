/**
 * Sidebar state that should follow the person, not the machine.
 * localStorage stays the fast/offline copy; this is the shared one.
 */

import type { SessionFolder } from "./session-folders";

export interface RemoteUiState {
  pins: Record<string, string[]>;
  unread: string[];
  /** sessionId → epoch ms of the last finished run. */
  completedAt: Record<string, number>;
  folders: SessionFolder[];
  folderAssignments: Record<string, string>;
}

const NO_STORE = { credentials: "same-origin" as RequestCredentials, cache: "no-store" as RequestCache };

function timestampMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) out[key] = Math.trunc(raw);
  }
  return out;
}

export async function readRemoteUiState(): Promise<RemoteUiState | null> {
  try {
    const res = await fetch("/api/ui-state", NO_STORE);
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<RemoteUiState> & { persisted?: boolean };
    if (data.persisted === false) return null;
    const pins = data.pins && typeof data.pins === "object" && !Array.isArray(data.pins)
      ? data.pins
      : {};
    const folders = Array.isArray((data as { folders?: unknown }).folders)
      ? (data as { folders: SessionFolder[] }).folders.filter((folder) => folder && typeof folder.id === "string" && typeof folder.name === "string")
      : [];
    const rawAssignments = (data as { folderAssignments?: unknown }).folderAssignments;
    const folderAssignments: Record<string, string> = {};
    if (rawAssignments && typeof rawAssignments === "object" && !Array.isArray(rawAssignments)) {
      for (const [id, folderId] of Object.entries(rawAssignments as Record<string, unknown>)) {
        if (typeof folderId === "string" && folderId) folderAssignments[id] = folderId;
      }
    }
    return {
      pins,
      unread: Array.isArray(data.unread) ? data.unread : [],
      completedAt: timestampMap(data.completedAt),
      folders,
      folderAssignments,
    };
  } catch {
    return null;
  }
}

export async function writeRemoteUiState(state: RemoteUiState): Promise<void> {
  try {
    await fetch("/api/ui-state", {
      ...NO_STORE,
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(state),
    });
  } catch {
    // Best effort: the local copy is still authoritative for this browser.
  }
}
