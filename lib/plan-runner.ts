import { readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  addSlot,
  applyDue,
  clearWaiting,
  disablePlan,
  enablePlan,
  markSlot,
  nextWaiting,
  removeWaiting,
  settleOnResume,
  slotDueMs,
  updateSlot,
  type PlanSlotPatch,
  type PlanState,
  type PlanTitleSource,
} from "./plan-send";
import { readPlan, writePlan } from "./plan-store";
import { getRpcSession, startRpcSession } from "./rpc-manager";
import { fileIsUnder, sessionsStoreRoot } from "./web-admin-scope";

const timers = new Map<string, ReturnType<typeof setTimeout>>();
// Next may load the API and scheduler in separate bundles in one process.
const runtime = globalThis as typeof globalThis & { planSending?: Map<string, string> };
const sending = runtime.planSending ??= new Map<string, string>();

export function isPlanSending(sessionId: string, attemptId?: string): boolean {
  return !!attemptId && sending.get(sessionId) === attemptId;
}

let resumed = false;

const MAX_TIMEOUT_MS = 2_147_000_000;

function sessionBusy(sessionId: string): boolean {
  const live = getRpcSession(sessionId);
  return Boolean(live?.isAlive() && live.isRunning());
}

async function deliver(sessionId: string, file: string, message: string): Promise<"busy" | "sent"> {
  const existing = getRpcSession(sessionId);
  const session = existing?.isAlive()
    ? existing
    : (await startRpcSession(sessionId, file, undefined)).session;
  if (session.isRunning()) return "busy";
  await session.send({ type: "prompt", message });
  return "sent";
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
    void fire(sessionId, file).catch(error => console.error("Plan storage failure", error));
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
  // Commit before even starting RPC. A crash at any later point leaves a
  // non-runnable record; only this process knows whether it is still live.
  const attemptId = randomBytes(16).toString("hex");
  writePlan(file, { ...state, slots: state.slots.map(slot =>
    slot.id === send.id ? { ...slot, attemptId } : slot) });
  sending.set(sessionId, attemptId);
  try {
    const result = await deliver(sessionId, file, send.text).catch(() => null);
    if (!result) return;
    const latest = readPlan(file, sessionId);
    const slot = latest.slots.find(item => item.id === send.id);
    if (slot?.status === "uncertain" && slot.attemptId === attemptId) {
      writePlan(file, markSlot(latest, send.id, result));
    }
  } finally {
    sending.delete(sessionId);
    armPlan(sessionId, file);
  }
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
    clear?: boolean;
    add?: { title?: string; titleSource?: PlanTitleSource; text: string; at: string };
    update?: { id: string } & PlanSlotPatch;
    remove?: string;
    resolve?: { id: string; attemptId: string; result: "sent" | "missed" };
  },
  now = Date.now(),
): PlanState {
  let state = readPlan(file, sessionId);
  if (command.resolve) {
    const { id, attemptId, result } = command.resolve;
    const slot = state.slots.find(item => item.id === id);
    if (slot?.status !== "uncertain" || !attemptId || slot.attemptId !== attemptId ||
        isPlanSending(sessionId, attemptId) || (result !== "sent" && result !== "missed")) {
      throw new Error("changed");
    }
    return savePlan(file, markSlot(state, id, result));
  }
  // A stale waiting editor must not re-arm an already delivered slot.
  if (command.update && state.slots.some(s => s.id === command.update?.id && s.status !== "waiting")) {
    throw new Error("changed");
  }
  if (command.update?.titleSource === "auto") {
    if (command.on !== undefined || command.clear || command.remove || command.add) throw new Error("auto_patch");
    // Leave existing timers alone for title-only changes.
    state = updateSlot(state, command.update.id, command.update, now);
    writePlan(file, state);
    return state;
  }
  if (command.clear) state = clearWaiting(state);
  if (command.on === true) state = enablePlan({ ...state, sessionId }, now);
  if (command.remove) state = removeWaiting(state, command.remove);
  if (command.update) {
    const { id, ...patch } = command.update;
    state = updateSlot(state, id, patch, now);
  }
  if (command.add) {
    const { text, at, title, titleSource } = command.add;
    state = addSlot(state, text, at, now, randomBytes(4).toString("hex"), title, titleSource);
  }
  if (command.on === false) state = disablePlan(state);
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
    try {
      const loaded = readPlan(sessionFile, "");
      if (!loaded.sessionId) continue;
      const state = settleOnResume(loaded, now, sessionBusy(loaded.sessionId));
      const changed = state.slots.some((slot, index) => slot.status !== loaded.slots[index]?.status);
      if (changed) writePlan(sessionFile, state);
      if (state.on) schedule(loaded.sessionId, sessionFile, state);
    } catch (error) {
      console.error("Plan recovery failed", planFile, (error as NodeJS.ErrnoException).code ?? "invalid plan");
    }
  }
}
