import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { emptyPlan, isPlanTitleSource, PLAN_TITLE_MAX, type PlanSlot, type PlanState, type PlanStatus } from "./plan-send";

const STATUSES = new Set<PlanStatus>(["waiting", "sent", "missed", "busy", "uncertain"]);

export function planPathForSession(sessionFile: string): string {
  return `${sessionFile}.plan.json`;
}

function asSlot(value: unknown): PlanSlot | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Partial<PlanSlot>;
  if (typeof row.id !== "string" || !row.id) return null;
  if (typeof row.text !== "string") return null;
  if (typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at))) return null;
  if (typeof row.status !== "string" || !STATUSES.has(row.status as PlanStatus)) return null;
  const title = typeof row.title === "string" ? row.title.trim().slice(0, PLAN_TITLE_MAX) : "";
  return {
    id: row.id,
    ...(title ? { title } : {}),
    titleSource: isPlanTitleSource(row.titleSource) ? row.titleSource : title ? "manual" : "fallback",
    text: row.text,
    at: new Date(row.at).toISOString(),
    status: row.status,
    ...(typeof row.attemptId === "string" ? { attemptId: row.attemptId } : {}),
  };
}

export function normalizePlan(value: unknown, sessionId: string): PlanState {
  const blank = emptyPlan(sessionId);
  if (!value || typeof value !== "object") return blank;
  const row = value as Partial<PlanState>;
  const slots = Array.isArray(row.slots) ? row.slots.flatMap((item) => {
    const slot = asSlot(item);
    return slot ? [slot] : [];
  }) : [];
  return {
    on: row.on === true,
    sessionId: typeof row.sessionId === "string" && row.sessionId ? row.sessionId : sessionId,
    slots,
  };
}

export function readPlan(sessionFile: string, sessionId: string): PlanState {
  try {
    return normalizePlan(JSON.parse(readFileSync(planPathForSession(sessionFile), "utf8")), sessionId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return emptyPlan(sessionId);
  }
}

export function writePlan(sessionFile: string, state: PlanState): void {
  const path = planPathForSession(sessionFile);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { flush: true });
  renameSync(tmp, path);
}
