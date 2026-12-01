import type { SessionInfo } from "@/lib/types";

/**
 * Overlay a catalogue row onto the session already on screen.
 *
 * Catalogue rows omit optional keys instead of setting them to undefined, so a
 * plain spread can never clear one that stopped being true: a hydrated row drops
 * `detailsPending`, a session that left a worktree drops `branch`/`isWorktree`,
 * and a fork whose parent went away drops `relation`. Reset those from the
 * refreshed row explicitly. Locally applied fields such as an auto-generated
 * title still survive until the next listing carries them.
 */
export function mergeCatalogRow(current: SessionInfo, refreshed: SessionInfo): SessionInfo {
  if (refreshed.detailsPending) {
    return {
      ...current,
      ...refreshed,
      name: refreshed.name ?? current.name,
      firstMessage: refreshed.firstMessage || current.firstMessage,
      messageCount: refreshed.messageCount || current.messageCount,
      detailsPending: true,
      relation: refreshed.relation,
      branch: refreshed.branch,
      isWorktree: refreshed.isWorktree,
    };
  }
  return {
    ...current,
    ...refreshed,
    detailsPending: refreshed.detailsPending,
    relation: refreshed.relation,
    branch: refreshed.branch,
    isWorktree: refreshed.isWorktree,
  };
}

/** Overlay a catalogue listing onto the rows already on screen. */
export function mergeSessionCatalog(current: SessionInfo[], incoming: SessionInfo[]): SessionInfo[] {
  const previous = new Map(current.map((session) => [session.id, session]));
  return incoming.map((row) => {
    const was = previous.get(row.id);
    return was ? mergeCatalogRow(was, row) : row;
  });
}
