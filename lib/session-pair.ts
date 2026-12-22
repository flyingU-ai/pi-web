/**
 * One pair of sessions in this browser. The host never sends the pack and
 * never writes it into the system prompt or MEMORY.md.
 */

const STORAGE_KEY = "pi-web:session-pair";
export const PAIR_CHANGE_EVENT = "pi-web:session-pair";

export function notifyPairChange(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(PAIR_CHANGE_EVENT));
}
export const NO_CONCLUSION = "这一轮没有单独的结论";

export interface SessionPairPending {
  packId: string;
  sourceId: string;
  targetId: string;
  throughEntryId: string;
  /** Exact text last copied into the other input. Not shown as a wrapper. */
  text?: string;
}

export interface SessionPair {
  criticId: string;
  workerId: string;
  /** Entry id already delivered from each source. */
  sentThrough: Record<string, string | undefined>;
  /**
   * First pack only: user-message entry where packing starts. Missing means the
   * session start. Ignored once sentThrough is set for that source.
   */
  rangeStart?: Record<string, string | undefined>;
  /**
   * First pack only: inclusive last entry of that round. Missing means through
   * the latest round. Ignored once sentThrough is set for that source.
   */
  rangeEnd?: Record<string, string | undefined>;
  pending: SessionPairPending | null;
}

/** One numbered seat group in a workspace. Labels are derived from array order: M1/S1, M2/S2... */
export interface SessionPairGroup extends SessionPair {
  id: number;
}

export const MAX_PAIR_GROUPS = 8;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type TextBlock = { type: string; text?: string };

export interface PairMessage {
  role: string;
  content?: string | TextBlock[];
}

function readRawMap(storage: StorageLike): Record<string, unknown> {
  const raw = storage.getItem(STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function writeRawMap(storage: StorageLike, map: Record<string, unknown>): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(map));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringMap(value: unknown): Record<string, string | undefined> {
  if (!isRecord(value)) return {};
  const out: Record<string, string | undefined> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" || item === undefined) out[key] = item;
  }
  return out;
}

function normalizePending(value: unknown): SessionPairPending | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.packId !== "string"
    || typeof value.sourceId !== "string"
    || typeof value.targetId !== "string"
    || typeof value.throughEntryId !== "string"
  ) return null;
  return {
    packId: value.packId,
    sourceId: value.sourceId,
    targetId: value.targetId,
    throughEntryId: value.throughEntryId,
    ...(typeof value.text === "string" ? { text: value.text } : {}),
  };
}

function normalizeGroup(raw: unknown, fallbackId: number): SessionPairGroup | null {
  if (!isRecord(raw)) return null;
  const criticId = typeof raw.criticId === "string" ? raw.criticId : "";
  const workerId = typeof raw.workerId === "string" ? raw.workerId : "";
  if (!criticId && !workerId) return null;
  const rawId = typeof raw.id === "number" && Number.isFinite(raw.id) && raw.id > 0 ? Math.trunc(raw.id) : fallbackId;
  return {
    id: rawId,
    criticId,
    workerId,
    sentThrough: stringMap(raw.sentThrough),
    rangeStart: stringMap(raw.rangeStart),
    rangeEnd: stringMap(raw.rangeEnd),
    pending: normalizePending(raw.pending),
  };
}

interface ScopePairs {
  nextId: number;
  groups: SessionPairGroup[];
}

function readScopePairs(raw: unknown): ScopePairs {
  if (isRecord(raw) && raw.version === 2 && Array.isArray(raw.pairs)) {
    const groups: SessionPairGroup[] = [];
    const seenIds = new Set<number>();
    const seenSessions = new Set<string>();
    let maxId = 0;
    for (const item of raw.pairs) {
      const group = normalizeGroup(item, maxId + 1);
      if (!group) continue;
      if (seenIds.has(group.id)) group.id = maxId + 1;
      // A session can hold only one seat; keep the first group that claims it.
      if ((group.criticId && seenSessions.has(group.criticId)) || (group.workerId && seenSessions.has(group.workerId))) {
        if (group.criticId && seenSessions.has(group.criticId)) group.criticId = "";
        if (group.workerId && seenSessions.has(group.workerId)) group.workerId = "";
        if (!group.criticId && !group.workerId) continue;
      }
      if (group.criticId) seenSessions.add(group.criticId);
      if (group.workerId) seenSessions.add(group.workerId);
      seenIds.add(group.id);
      if (group.id > maxId) maxId = group.id;
      groups.push(group);
      if (groups.length >= MAX_PAIR_GROUPS) break;
    }
    const nextId = typeof raw.nextId === "number" && Number.isFinite(raw.nextId)
      ? Math.max(Math.trunc(raw.nextId), maxId + 1)
      : maxId + 1;
    return { nextId, groups };
  }
  const legacy = normalizeGroup(raw, 1);
  return { nextId: legacy ? 2 : 1, groups: legacy ? [legacy] : [] };
}

export function readPairGroups(scope: string, storage: StorageLike | null): SessionPairGroup[] {
  if (!storage || !scope) return [];
  try {
    return readScopePairs(readRawMap(storage)[scope]).groups;
  } catch {
    return [];
  }
}

export function writePairGroups(scope: string, groups: readonly SessionPairGroup[], storage: StorageLike | null): void {
  if (!storage || !scope) return;
  try {
    const map = readRawMap(storage);
    const clean: SessionPairGroup[] = [];
    const seenSessions = new Set<string>();
    for (const group of groups) {
      if (!group || (!group.criticId && !group.workerId)) continue;
      const criticId = group.criticId && !seenSessions.has(group.criticId) ? group.criticId : "";
      const workerId = group.workerId && !seenSessions.has(group.workerId) ? group.workerId : "";
      if (!criticId && !workerId) continue;
      if (criticId) seenSessions.add(criticId);
      if (workerId) seenSessions.add(workerId);
      clean.push({
        id: typeof group.id === "number" && Number.isFinite(group.id) && group.id > 0 ? Math.trunc(group.id) : clean.length + 1,
        criticId,
        workerId,
        sentThrough: { ...(group.sentThrough || {}) },
        rangeStart: { ...(group.rangeStart || {}) },
        rangeEnd: { ...(group.rangeEnd || {}) },
        pending: group.pending ?? null,
      });
      if (clean.length >= MAX_PAIR_GROUPS) break;
    }
    if (clean.length === 0) {
      delete map[scope];
    } else {
      const maxId = clean.reduce((max, group) => Math.max(max, group.id), 0);
      map[scope] = { version: 2, nextId: maxId + 1, pairs: clean };
    }
    writeRawMap(storage, map);
  } catch {
    // storage unavailable
  }
}

/** Legacy single-pair read (first group). New code should use readPairForSession. */
export function readPair(scope: string, storage: StorageLike | null): SessionPair | null {
  if (!storage || !scope) return null;
  try {
    return readScopePairs(readRawMap(storage)[scope]).groups[0] ?? null;
  } catch {
    return null;
  }
}

export function readPairForSession(scope: string, sessionId: string, storage: StorageLike | null): SessionPairGroup | null {
  if (!sessionId) return null;
  return readPairGroups(scope, storage).find((group) => (
    group.criticId === sessionId || group.workerId === sessionId
  )) ?? null;
}

export function readPairGroupById(scope: string, pairId: number, storage: StorageLike | null): SessionPairGroup | null {
  return readPairGroups(scope, storage).find((group) => group.id === pairId) ?? null;
}

/** Legacy single-pair write. Without an id it replaces the scope with one group. */
export function writePair(scope: string, pair: SessionPair | null, storage: StorageLike | null): void {
  if (!storage || !scope) return;
  try {
    const map = readRawMap(storage);
    if (!pair) {
      delete map[scope];
      writeRawMap(storage, map);
      return;
    }
    const id = typeof (pair as Partial<SessionPairGroup>).id === "number"
      ? (pair as SessionPairGroup).id
      : 1;
    const group: SessionPairGroup = {
      id,
      criticId: pair.criticId || "",
      workerId: pair.workerId || "",
      sentThrough: { ...(pair.sentThrough || {}) },
      rangeStart: { ...(pair.rangeStart || {}) },
      rangeEnd: { ...(pair.rangeEnd || {}) },
      pending: pair.pending ?? null,
    };
    writePairGroups(scope, [group], storage);
  } catch {
    // storage unavailable
  }
}

export function savePairGroup(scope: string, group: SessionPairGroup, storage: StorageLike | null): void {
  if (!storage || !scope) return;
  const groups = readPairGroups(scope, storage);
  const index = groups.findIndex((item) => item.id === group.id);
  if (index >= 0) groups[index] = group;
  else groups.push(group);
  writePairGroups(scope, groups, storage);
}

export function otherSeat(pair: SessionPair, sessionId: string): { id: string; role: "critic" | "worker" } | null {
  if (pair.criticId === sessionId && pair.workerId) return { id: pair.workerId, role: "worker" };
  if (pair.workerId === sessionId && pair.criticId) return { id: pair.criticId, role: "critic" };
  return null;
}

export type PairSeatName = "master" | "slave";

/** Master is the seat that issues intent. Slave is the seat that carries it out. */
export function seatOf(pair: SessionPair | null, sessionId: string): PairSeatName | null {
  if (!pair || !sessionId) return null;
  if (pair.criticId === sessionId) return "master";
  if (pair.workerId === sessionId) return "slave";
  return null;
}

export function seatInfo(
  groups: readonly SessionPairGroup[],
  sessionId: string,
): { seat: PairSeatName; label: string; group: SessionPairGroup; index: number } | null {
  if (!sessionId) return null;
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];
    if (group.criticId === sessionId) return { seat: "master", label: `M${index + 1}`, group, index };
    if (group.workerId === sessionId) return { seat: "slave", label: `S${index + 1}`, group, index };
  }
  return null;
}

export function seatLabelOf(groups: readonly SessionPairGroup[], sessionId: string): string | null {
  return seatInfo(groups, sessionId)?.label ?? null;
}

/** Assign a session to M/S of one group (existing id or null = new group), or clear with seat=null. */
export function assignSeatInGroups(
  groups: readonly SessionPairGroup[],
  targetPairId: number | null,
  sessionId: string,
  seat: PairSeatName | null,
): SessionPairGroup[] {
  if (!sessionId) return [...groups];
  const cleaned = groups
    .map((group) => {
      let criticId = group.criticId;
      let workerId = group.workerId;
      let pending = group.pending;
      if (criticId === sessionId) criticId = "";
      if (workerId === sessionId) workerId = "";
      if (pending && (pending.sourceId === sessionId || pending.targetId === sessionId)) pending = null;
      return { ...group, criticId, workerId, pending };
    })
    .filter((group) => group.criticId || group.workerId);
  if (!seat) return cleaned.slice(0, MAX_PAIR_GROUPS);
  let targetIndex = targetPairId === null
    ? -1
    : cleaned.findIndex((group) => group.id === targetPairId);
  let next = cleaned;
  if (targetIndex < 0) {
    if (cleaned.length >= MAX_PAIR_GROUPS) return cleaned;
    const maxId = cleaned.reduce((max, group) => Math.max(max, group.id), 0);
    const created: SessionPairGroup = {
      id: maxId + 1,
      criticId: "",
      workerId: "",
      sentThrough: {},
      rangeStart: {},
      rangeEnd: {},
      pending: null,
    };
    next = [...cleaned, created];
    targetIndex = next.length - 1;
  }
  const current = next[targetIndex];
  const updated: SessionPairGroup = {
    ...current,
    criticId: seat === "master" ? sessionId : (current.criticId === sessionId ? "" : current.criticId),
    workerId: seat === "slave" ? sessionId : (current.workerId === sessionId ? "" : current.workerId),
    pending: current.pending && (current.pending.sourceId === sessionId || current.pending.targetId === sessionId)
      ? null
      : current.pending,
  };
  next = next.map((group, index) => (index === targetIndex ? updated : group));
  return next;
}

export function assignSessionSeat(
  scope: string,
  sessionId: string,
  targetPairId: number | null,
  seat: PairSeatName | null,
  storage: StorageLike | null,
): SessionPairGroup[] {
  if (!scope || !sessionId) return [];
  const groups = readPairGroups(scope, storage);
  const next = assignSeatInGroups(groups, targetPairId, sessionId, seat);
  writePairGroups(scope, next, storage);
  return next;
}

export function assignSeat(pair: SessionPair | null, sessionId: string, seat: PairSeatName | null): SessionPair | null {
  const next: SessionPair = {
    criticId: pair?.criticId === sessionId ? "" : (pair?.criticId || ""),
    workerId: pair?.workerId === sessionId ? "" : (pair?.workerId || ""),
    sentThrough: { ...(pair?.sentThrough || {}) },
    rangeStart: { ...(pair?.rangeStart || {}) },
    rangeEnd: { ...(pair?.rangeEnd || {}) },
    pending: pair?.pending && pair.pending.sourceId !== sessionId && pair.pending.targetId !== sessionId
      ? pair.pending
      : null,
  };
  if (seat === "master") next.criticId = sessionId;
  if (seat === "slave") next.workerId = sessionId;
  if (!next.criticId && !next.workerId) return null;
  return next;
}

/** Empty → master → slave → empty. A new master or slave replaces the previous one. */
export function cycleSeat(pair: SessionPair | null, sessionId: string): SessionPair | null {
  const current = seatOf(pair, sessionId);
  const next = current === null ? "master" : current === "master" ? "slave" : null;
  return assignSeat(pair, sessionId, next);
}

function visibleText(content: PairMessage["content"]): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string" && block.text.trim())
    .map((block) => block.text!.trim())
    .join("\n")
    .trim();
}

function lastAssistantText(messages: PairMessage[]): string {
  let conclusion = "";
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const blocks = message.content.filter((block) => block.type === "text" && block.text?.trim());
    if (blocks.length > 0) conclusion = blocks[blocks.length - 1].text!.trim();
  }
  return conclusion;
}

export interface PackedRounds {
  packId: string;
  text: string;
  throughEntryId: string | null;
  rounds: number;
}

/** User text plus the last human-facing assistant sentence. Tool logs stay out. */
export interface UserTurn {
  userEntryId: string;
  throughEntryId: string;
  skipBeforeEntryId?: string;
  label: string;
}

/** One row per user message. The through id includes that round's conclusion. */
export function listUserTurns(messages: readonly PairMessage[], entryIds: readonly string[]): UserTurn[] {
  const turns: UserTurn[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role !== "user") continue;
    let end = index;
    for (let next = index + 1; next < messages.length; next += 1) {
      if (messages[next].role === "user") break;
      end = next;
    }
    const userEntryId = entryIds[index] || "";
    const throughEntryId = entryIds[end] || userEntryId;
    if (!userEntryId || !throughEntryId) continue;
    const intent = visibleText(messages[index].content).replace(/\s+/g, " ");
    turns.push({
      userEntryId,
      throughEntryId,
      skipBeforeEntryId: index > 0 ? entryIds[index - 1] : undefined,
      label: intent.slice(0, 48) || "（这条没有文字）",
    });
  }
  return turns;
}

/**
 * Marks the person set in the transcript win. After a pack is sent those marks
 * are cleared, and the next pack continues from the cursor to the latest round.
 */
export function pairPackBounds(pair: SessionPair, sourceId: string): {
  delivered: boolean;
  after?: string;
  startUserId?: string;
  until?: string;
} {
  const startUserId = pair.rangeStart?.[sourceId];
  const until = pair.rangeEnd?.[sourceId];
  if (startUserId || until) return { delivered: false, startUserId, until };
  const delivered = pair.sentThrough?.[sourceId];
  if (delivered) return { delivered: true, after: delivered };
  return { delivered: false };
}

/**
 * Double-click chooses the pack. One cell selects that turn.
 * A second cell selects every turn between the two, including both.
 * Double-clicking a chosen cell again clears that cell.
 * The last cell that stayed chosen is the anchor for the next range.
 */
export function nextPairSelection(
  turns: readonly UserTurn[],
  startUserId: string | undefined,
  endThroughId: string | undefined,
  lastClickedUserId: string | undefined,
  clicked: UserTurn,
): { startUserId?: string; endThroughId?: string; lastClickedUserId?: string } {
  const indexOf = (userId: string | undefined) => turns.findIndex((turn) => turn.userEntryId === userId);
  const clickedIndex = indexOf(clicked.userEntryId);
  if (clickedIndex < 0) return { startUserId, endThroughId, lastClickedUserId };

  const startIndex = indexOf(startUserId);
  const endTurn = turns.find((turn) => turn.throughEntryId === endThroughId);
  const endIndex = endTurn ? indexOf(endTurn.userEntryId) : -1;
  const single = startIndex >= 0 && startIndex === endIndex;
  const hitsStart = startIndex >= 0 && startIndex === clickedIndex;
  const hitsEnd = endIndex >= 0 && endIndex === clickedIndex;

  if (hitsStart || hitsEnd) {
    if (single || (hitsStart && hitsEnd)) return {};
    const keep = turns[hitsStart ? endIndex : startIndex];
    return {
      startUserId: keep.userEntryId,
      endThroughId: keep.throughEntryId,
      lastClickedUserId: keep.userEntryId,
    };
  }

  const hasSelection = startIndex >= 0 || endIndex >= 0;
  const remembered = indexOf(lastClickedUserId);
  const anchor = hasSelection
    ? (remembered >= 0 ? remembered : (endIndex >= 0 ? endIndex : startIndex))
    : -1;
  if (anchor < 0) {
    return {
      startUserId: clicked.userEntryId,
      endThroughId: clicked.throughEntryId,
      lastClickedUserId: clicked.userEntryId,
    };
  }
  const low = Math.min(anchor, clickedIndex);
  const high = Math.max(anchor, clickedIndex);
  return {
    startUserId: turns[low].userEntryId,
    endThroughId: turns[high].throughEntryId,
    lastClickedUserId: clicked.userEntryId,
  };
}

export function packIntentConclusions(
  messages: readonly PairMessage[],
  entryIds: readonly string[],
  afterEntryId: string | undefined,
  sourceTitle: string,
  packId: string,
  untilEntryId?: string,
): PackedRounds {
  let start = 0;
  if (afterEntryId) {
    const cursor = entryIds.indexOf(afterEntryId);
    if (cursor >= 0) start = cursor + 1;
  }
  const untilIndex = untilEntryId ? entryIds.indexOf(untilEntryId) : -1;

  const rounds: string[] = [];
  let throughEntryId: string | null = null;
  for (let index = start; index < messages.length; index += 1) {
    if (untilIndex >= 0 && index > untilIndex) break;
    const message = messages[index];
    if (message.role !== "user") continue;
    const intent = visibleText(message.content);
    const span: PairMessage[] = [];
    let end = index;
    for (let next = index + 1; next < messages.length; next += 1) {
      if (untilIndex >= 0 && next > untilIndex) break;
      if (messages[next].role === "user") break;
      span.push(messages[next]);
      end = next;
    }
    const conclusion = lastAssistantText(span) || NO_CONCLUSION;
    if (!intent && conclusion === NO_CONCLUSION) continue;
    rounds.push(`意图：${intent || "（这条没有文字）"}\n结论：${conclusion}`);
    throughEntryId = entryIds[end] || entryIds[index] || throughEntryId;
  }

  void sourceTitle;
  const text = rounds.join("\n\n");
  return { packId, text, throughEntryId, rounds: rounds.length };
}

const LEGACY_PACK_END = "【对席完】";

function legacyPackSuffix(existing: string): string | null {
  const start = existing.indexOf("【对席 ");
  const stop = existing.indexOf(LEGACY_PACK_END);
  if (start < 0 || stop <= start) return null;
  return existing.slice(stop + LEGACY_PACK_END.length).replace(/^\n+/, "");
}

/** Keep anything the person already typed after the previous copy. */
export function replaceUnsentPack(existing: string, pack: string, previous?: string): string {
  const legacy = legacyPackSuffix(existing);
  if (legacy !== null) return legacy ? `${pack}\n${legacy}` : pack;
  const needle = previous?.trim();
  if (needle) {
    const at = existing.indexOf(needle);
    if (at >= 0) {
      const suffix = existing.slice(at + needle.length).replace(/^\n+/, "");
      const prefix = existing.slice(0, at).replace(/\n+$/, "");
      const head = prefix ? `${prefix}\n` : "";
      return suffix ? `${head}${pack}\n${suffix}` : `${head}${pack}`;
    }
  }
  return pack;
}

/**
 * Put a copy into a draft.
 * A previous copy is replaced. Text the person already typed stays after it.
 * An automatic update leaves a draft alone when it cannot find the previous copy.
 * Returns null when an automatic update should not write.
 */
export function mergePairDraft(existing: string, pack: string, mode: "manual" | "auto", previous?: string): string | null {
  const needle = previous?.trim();
  if (legacyPackSuffix(existing) !== null || (needle && existing.includes(needle))) {
    return replaceUnsentPack(existing, pack, previous);
  }
  if (!existing.trim()) return pack;
  if (mode === "auto") return null;
  return `${pack}\n${existing.replace(/^\n+/, "")}`;
}

/** Drop the unsent copy. Text the person typed after it stays. */
export function stripUnsentPack(existing: string, previous?: string): string {
  const legacy = legacyPackSuffix(existing);
  if (legacy !== null) return legacy;
  const needle = previous?.trim();
  if (!needle) return existing;
  const at = existing.indexOf(needle);
  if (at < 0) return existing;
  const suffix = existing.slice(at + needle.length).replace(/^\n+/, "");
  const prefix = existing.slice(0, at).replace(/\n+$/, "");
  if (prefix && suffix) return `${prefix}\n${suffix}`;
  return prefix || suffix;
}

export function commitPairDelivery(scope: string, targetSessionId: string, sentText: string, storage: StorageLike | null): void {
  if (!storage || !scope) return;
  try {
    const groups = readPairGroups(scope, storage);
    let changed = false;
    let pendingMatch = false;
    const next = groups.map((group) => {
      const pending = group.pending;
      if (!pending || pending.targetId !== targetSessionId) return group;
      pendingMatch = true;
      const copied = pending.text?.trim();
      if (!copied || !sentText.includes(copied)) return group;
      changed = true;
      return {
        ...group,
        sentThrough: { ...group.sentThrough, [pending.sourceId]: pending.throughEntryId },
        rangeStart: { ...group.rangeStart, [pending.sourceId]: undefined },
        rangeEnd: { ...group.rangeEnd, [pending.sourceId]: undefined },
        pending: null,
      };
    });
    if (!pendingMatch || !changed) return;
    writePairGroups(scope, next, storage);
  } catch {
    // storage unavailable
  }
}
