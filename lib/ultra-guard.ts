import type { UltraLimits } from "./ultra-mode";

export interface UltraTaskState {
  baselineParentTokens: number;
  spawned: number;
  reserved: number;
  childSessionIds: Set<string>;
  childTokens: Map<string, number>;
  reservations: Set<string>;
}

export interface UltraTaskSnapshot {
  spawned: number;
  reserved: number;
  parentDeltaTokens: number;
  childTokens: number;
  totalTokens: number;
}

export type UltraReservation =
  | { ok: true; reservationId: string }
  | { ok: false; reason: string };

declare global {
  // Replace a stale pre-hot-reload value rather than calling Map methods on it.
  var __piUltraTasks: Map<string, UltraTaskState> | undefined;
}

let reservationSeq = 0;

function getTasks(): Map<string, UltraTaskState> {
  if (!(globalThis.__piUltraTasks instanceof Map)) globalThis.__piUltraTasks = new Map();
  return globalThis.__piUltraTasks;
}

function newTask(baselineParentTokens: number): UltraTaskState {
  return {
    baselineParentTokens,
    spawned: 0,
    reserved: 0,
    childSessionIds: new Set(),
    childTokens: new Map(),
    reservations: new Set(),
  };
}

function getTask(parentSessionId: string, fallbackParentTokens: number): UltraTaskState {
  const tasks = getTasks();
  let task = tasks.get(parentSessionId);
  if (!task) {
    task = newTask(Number.isFinite(fallbackParentTokens) ? fallbackParentTokens : 0);
    tasks.set(parentSessionId, task);
  }
  return task;
}

export function resetUltraTask(parentSessionId: string, baselineParentTokens: number): void {
  getTasks().set(
    parentSessionId,
    newTask(Number.isFinite(baselineParentTokens) ? baselineParentTokens : 0),
  );
}

export function clearUltraTask(parentSessionId: string): void {
  getTasks().delete(parentSessionId);
}

export function clearAllUltraTasksForTests(): void {
  getTasks().clear();
}

export function ultraTaskSnapshot(
  parentSessionId: string,
  parentTokens: number,
  childTokensOf: (sessionId: string) => number = () => 0,
): UltraTaskSnapshot {
  const safeParentTokens = Number.isFinite(parentTokens) ? parentTokens : 0;
  const task = getTask(parentSessionId, safeParentTokens);
  const parentDeltaTokens = Math.max(0, safeParentTokens - task.baselineParentTokens);
  let childTokens = 0;
  for (const id of task.childSessionIds) {
    const rawLive = childTokensOf(id);
    const live = Number.isFinite(rawLive) && rawLive > 0 ? rawLive : 0;
    const recorded = task.childTokens.get(id) ?? 0;
    childTokens += Math.max(live, recorded);
  }
  return {
    spawned: task.spawned,
    reserved: task.reserved,
    parentDeltaTokens,
    childTokens,
    totalTokens: parentDeltaTokens + childTokens,
  };
}

export function reserveUltraSpawn(
  parentSessionId: string,
  limits: UltraLimits,
  snapshot: UltraTaskSnapshot,
): UltraReservation {
  const task = getTask(parentSessionId, 0);
  if (task.spawned + task.reserved >= limits.maxSubagents) {
    return {
      ok: false,
      reason: `Ultra limit reached: at most ${limits.maxSubagents} subagents per task. Stop delegating and synthesize results from existing work.`,
    };
  }
  if (snapshot.totalTokens >= limits.tokenBudget) {
    return {
      ok: false,
      reason: `Ultra token budget exhausted (${snapshot.totalTokens} / ${limits.tokenBudget} tokens). Do not start more subagents; summarize existing results.`,
    };
  }
  reservationSeq += 1;
  const reservationId = `ultra-${process.pid}-${reservationSeq}`;
  task.reserved += 1;
  task.reservations.add(reservationId);
  return { ok: true, reservationId };
}

export function commitUltraSpawn(
  parentSessionId: string,
  reservationId: string,
  childSessionId: string,
): void {
  const task = getTasks().get(parentSessionId);
  if (!task || !task.reservations.has(reservationId)) return;
  task.reservations.delete(reservationId);
  task.reserved = Math.max(0, task.reserved - 1);
  task.spawned += 1;
  task.childSessionIds.add(childSessionId);
  if (!task.childTokens.has(childSessionId)) task.childTokens.set(childSessionId, 0);
}

export function releaseUltraSpawn(parentSessionId: string, reservationId: string): void {
  const task = getTasks().get(parentSessionId);
  if (!task || !task.reservations.has(reservationId)) return;
  task.reservations.delete(reservationId);
  task.reserved = Math.max(0, task.reserved - 1);
}

export function recordUltraChildToken(
  parentSessionId: string,
  childSessionId: string,
  tokens: number,
): void {
  const task = getTasks().get(parentSessionId);
  if (!task) return;
  task.childSessionIds.add(childSessionId);
  const safe = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  task.childTokens.set(
    childSessionId,
    Math.max(task.childTokens.get(childSessionId) ?? 0, safe),
  );
}
