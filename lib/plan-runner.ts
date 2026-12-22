import { readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  addSlot,
  applyDue,
  disablePlan,
  markSlot,
  nextWaiting,
  removeWaiting,
  settleOnResume,
  slotDueMs,
  updateSlot,
  type PlanSlotPatch,
  type PlanState,
} from "./plan-send";
import { readPlan, writePlan } from "./plan-store";
import { getRpcSession, startRpcSession } from "./rpc-manager";
import { fileIsUnder, sessionsStoreRoot } from "./web-admin-scope";

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const sending = new Set<string>();
let resumed = false;

const MAX_TIMEOUT_MS = 2_147_000_000;

function sessionBusy(sessionId: string): boolean {
  const live = getRpcSession(sessionId);
  return Boolean(live?.isAlive() && live.isRunning());
}

async function deliver(sessionId: string, file: string, message: string): Promise<void> {
  const existing = getRpcSession(sessionId);
  const session = existing?.isAlive()
    ? existing
    : (await startRpcSession(sessionId, file, undefined)).session;
  if (session.isRunning()) throw new Error("busy");
  await session.send({ type: "prompt", message });
}

function clearTimer(sessionId: string): void {
  const timer = timers.get(sessionId);
  if (timer) clearTimeout(timer);
  timers.delete(sessionId);
}

export function forgetPlan(sessionId: string): void {
  clearTimer(sessionId);
}

function schedule(sessionId: string, file: string, state: PlanState, now = Date.now()): void {
  clearTimer(sessionId);
  const next = nextWaiting(state);
  if (!next) return;
  const delay = Math.max(0, Math.min(slotDueMs(next) - now, MAX_TIMEOUT_MS));
  const timer = setTimeout(() => {
    void fire(sessionId, file);
  }, delay);
  timer.unref?.();
  timers.set(sessionId, timer);
}

async function fire(sessionId: string, file: string): Promise<void> {
  if (sending.has(sessionId)) return;
  const now = Date.now();
  const current = readPlan(file, sessionId);
  const { state, send } = applyDue(current, now, sessionBusy(sessionId));
  if (!send) {
    if (state !== current) writePlan(file, state);
    schedule(sessionId, file, readPlan(file, sessionId));
    return;
  }
  sending.add(sessionId);
  let retryLater = false;
  try {
    await deliver(sessionId, file, send.text);
    writePlan(file, state);
  } catch (error) {
    const busy = error instanceof Error && error.message === "busy";
    writePlan(file, markSlot(current, send.id, busy ? "busy" : "waiting"));
    retryLater = !busy;
  } finally {
    sending.delete(sessionId);
  }
  if (retryLater) {
    clearTimer(sessionId);
    const timer = setTimeout(() => {
      void fire(sessionId, file);
    }, 60_000);
    timer.unref?.();
    timers.set(sessionId, timer);
    return;
  }
  schedule(sessionId, file, readPlan(file, sessionId));
}

export function armPlan(sessionId: string, file: string): void {
  schedule(sessionId, file, readPlan(file, sessionId));
}

export function savePlan(file: string, state: PlanState): PlanState {
  writePlan(file, state);
  if (state.on && state.sessionId) armPlan(state.sessionId, file);
  else if (state.sessionId) forgetPlan(state.sessionId);
  return state;
}

export function commandPlan(
  file: string,
  sessionId: string,
  command: {
    on?: boolean;
    add?: { title?: string; text: string; at: string };
    update?: { id: string } & PlanSlotPatch;
    remove?: string;
  },
  now = Date.now(),
): PlanState {
  let state = readPlan(file, sessionId);
  if (command.on === false) state = disablePlan(state);
  if (command.on === true) state = { ...state, on: true, sessionId };
  if (command.remove) state = removeWaiting(state, command.remove);
  if (command.update) {
    const { id, ...patch } = command.update;
    state = updateSlot(state, id, patch, now);
  }
  if (command.add) {
    state = addSlot(state, command.add.text, command.add.at, now, randomBytes(4).toString("hex"), command.add.title ?? "");
  }
  return savePlan(file, state);
}

function collectPlanFiles(dir: string, depth: number, out: string[]): void {
  if (depth > 2) return;
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectPlanFiles(path, depth + 1, out);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".jsonl.plan.json")) out.push(path);
  }
}

/** Session records live in `<sessions>/<login>/pi`. Do not follow links into terminal data or skills. */
function walkPlanFiles(root: string, out: string[]): void {
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    collectPlanFiles(join(root, entry.name, "pi"), 0, out);
  }
}

export function resumePlanLoops(): void {
  if (resumed) return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  resumed = true;
  const root = sessionsStoreRoot();
  const files: string[] = [];
  if (fileIsUnder(root, root)) walkPlanFiles(root, files);
  const now = Date.now();
  for (const planFile of files) {
    if (!planFile.endsWith(".jsonl.plan.json")) continue;
    const sessionFile = planFile.slice(0, -".plan.json".length);
    if (!fileIsUnder(sessionFile, root)) continue;
    const loaded = readPlan(sessionFile, "");
    if (!loaded.sessionId) continue;
    const state = settleOnResume(loaded, now, sessionBusy(loaded.sessionId));
    const changed = state.slots.some((slot, index) => slot.status !== loaded.slots[index]?.status);
    if (changed) writePlan(sessionFile, state);
    if (state.on) armPlan(loaded.sessionId, sessionFile);
  }
}
