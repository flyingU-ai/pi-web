/**
 * Sidebar ordering for session families.
 *
 * Two rules, in this order:
 *   1. Pinned families always sit above unpinned ones. The groups never mix.
 *   2. Inside a group, the most recently used family comes first. "Used" is the
 *      newest of: on-disk activity (`modified`), the moment the person opened it
 *      (`lastUsedAt`), and the moment a background run finished (`completedAt`),
 *      so a task that just completed jumps to the head of its own group.
 *
 * While a run is in flight its family keeps the activity value it had when the
 * run started (`frozenActivity`), so streaming writes cannot make rows shuffle
 * under the pointer. The caller records the frozen value on start and drops it
 * on finish.
 *
 * `pinnedIds` matches any session id in the family, not only the root: a fork of
 * a pinned session stays in the pinned group.
 */

import type { SessionFamily } from "./session-family";

export type ActivityMap = Readonly<Record<string, number | undefined>>;

export interface OrderSessionFamiliesOptions {
  pinnedIds: readonly string[];
  lastUsedAt?: ActivityMap;
  completedAt?: ActivityMap;
  /** root session id → activity when its run started. */
  frozenActivity?: ReadonlyMap<string, number>;
}

export interface OrderedSessionFamilies {
  families: SessionFamily[];
  /** How many leading entries belong to the pinned group. */
  pinnedCount: number;
}

function parseTime(value: string | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function familyIds(family: SessionFamily): string[] {
  return [family.root.id, ...family.subagents.map((subagent) => subagent.id)];
}

/** Newest of disk activity, explicit open, and completion, over every member. */
export function sessionFamilyActivity(
  family: SessionFamily,
  opts: Pick<OrderSessionFamiliesOptions, "lastUsedAt" | "completedAt">,
): number {
  let activity = Math.max(
    parseTime(family.root.modified),
    parseTime(family.latestModified),
  );
  for (const id of familyIds(family)) {
    const used = opts.lastUsedAt?.[id];
    if (typeof used === "number" && used > activity) activity = used;
    const completed = opts.completedAt?.[id];
    if (typeof completed === "number" && completed > activity) activity = completed;
  }
  return activity;
}

export function isPinnedFamily(family: SessionFamily, pinnedIds: readonly string[]): boolean {
  if (pinnedIds.length === 0) return false;
  const pinned = new Set(pinnedIds);
  return familyIds(family).some((id) => pinned.has(id));
}

/**
 * Order families for the sidebar. Stable for equal activity: pinned rank (how
 * the person pinned them) then session id, so a redraw never swaps two rows.
 */
export function orderSessionFamilies(
  families: readonly SessionFamily[],
  opts: OrderSessionFamiliesOptions,
): OrderedSessionFamilies {
  const pinnedIds = opts.pinnedIds;
  const pinRank = new Map(pinnedIds.map((id, index) => [id, index]));
  const activityOf = (family: SessionFamily): number => {
    const frozen = opts.frozenActivity?.get(family.root.id);
    if (typeof frozen === "number") return frozen;
    return sessionFamilyActivity(family, opts);
  };

  const pinned: Array<{ family: SessionFamily; activity: number; rank: number }> = [];
  const rest: Array<{ family: SessionFamily; activity: number }> = [];

  for (const family of families) {
    const activity = activityOf(family);
    if (isPinnedFamily(family, pinnedIds)) {
      const ranks = familyIds(family)
        .map((id) => pinRank.get(id))
        .filter((rank): rank is number => typeof rank === "number");
      pinned.push({
        family,
        activity,
        rank: ranks.length ? Math.min(...ranks) : Number.MAX_SAFE_INTEGER,
      });
    } else {
      rest.push({ family, activity });
    }
  }

  pinned.sort((a, b) => (
    b.activity - a.activity
    || a.rank - b.rank
    || a.family.root.id.localeCompare(b.family.root.id)
  ));
  rest.sort((a, b) => (
    b.activity - a.activity
    || a.family.root.id.localeCompare(b.family.root.id)
  ));

  return {
    families: [...pinned.map((entry) => entry.family), ...rest.map((entry) => entry.family)],
    pinnedCount: pinned.length,
  };
}
