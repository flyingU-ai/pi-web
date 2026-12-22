/** One-shot prompts the user armed from the Plan panel. Times are instants, not a daily repeat. */

export const PLAN_GRACE_MS = 3 * 60 * 1000;
export const PLAN_TEXT_MAX = 8_000;
export const PLAN_TITLE_MAX = 120;
export const PLAN_WAITING_MAX = 8;
export const PLAN_HISTORY_MAX = 20;

export type PlanStatus = "waiting" | "sent" | "missed" | "busy" | "uncertain";
export type PlanTitleSource = "manual" | "fallback" | "auto";

export function isPlanTitleSource(value: unknown): value is PlanTitleSource {
  return value === "manual" || value === "fallback" || value === "auto";
}

export interface PlanSlot {
  id: string;
  /** Optional short subject shown as the row title. */
  title?: string;
  titleSource?: PlanTitleSource;
  text: string;
  /** UTC instant. The panel edits it as Beijing wall time. */
  at: string;
  status: PlanStatus;
  attemptId?: string;
}

export interface PlanState {
  on: boolean;
  sessionId: string;
  slots: PlanSlot[];
}

export function emptyPlan(sessionId: string): PlanState {
  return { on: false, sessionId, slots: [] };
}

export function slotDueMs(slot: Pick<PlanSlot, "at">): number {
  const due = Date.parse(slot.at);
  return Number.isFinite(due) ? due : Number.NaN;
}

export type DueAction = "wait" | "send" | "miss" | "busy";

/** What a waiting slot should do at `now`. Finished slots stay as they are. */
export function dueAction(slot: PlanSlot, now: number, busy: boolean): DueAction | "keep" {
  if (slot.status !== "waiting") return "keep";
  const due = slotDueMs(slot);
  if (!Number.isFinite(due)) return "miss";
  if (due > now) return "wait";
  if (now - due > PLAN_GRACE_MS) return "miss";
  if (busy) return "busy";
  return "send";
}

/**
 * Advance every waiting slot. At most one prompt is returned, the earliest that is due.
 * A later slot that is also due stays waiting until the next pass.
 */
export function applyDue(
  state: PlanState,
  now: number,
  busy: boolean,
): { state: PlanState; send: PlanSlot | null } {
  if (!state.on) return { state, send: null };
  const waiting = state.slots
    .filter((slot) => slot.status === "waiting" && Number.isFinite(slotDueMs(slot)))
    .sort((a, b) => slotDueMs(a) - slotDueMs(b));
  const sendId = waiting.find((slot) => dueAction(slot, now, busy) === "send")?.id;
  let send: PlanSlot | null = null;
  const slots = state.slots.map((slot) => {
    const action = dueAction(slot, now, busy);
    if (action === "keep" || action === "wait") return slot;
    if (action === "send" && slot.id !== sendId) return slot;
    if (action === "send") send = slot;
    const status: PlanStatus = action === "send" ? "uncertain" : action === "miss" ? "missed" : "busy";
    return { ...slot, status };
  });
  return { state: { ...state, slots }, send };
}

export function markSlot(state: PlanState, id: string, status: PlanStatus): PlanState {
  return {
    ...state,
    slots: state.slots.map((slot) => (slot.id === id ? { ...slot, status } : slot)),
  };
}

export function disablePlan(state: PlanState): PlanState {
  return { ...state, on: false };
}

/** Explicit resume skips even deadlines within the restart grace window. */
export function enablePlan(state: PlanState, now: number): PlanState {
  if (state.on) return state;
  return {
    ...state,
    on: true,
    slots: state.slots.map((slot) => slot.status === "waiting" && slotDueMs(slot) <= now
      ? { ...slot, status: "missed" } : slot),
  };
}

export function clearWaiting(state: PlanState): PlanState {
  return {
    ...state,
    slots: state.slots.filter((slot) => slot.status !== "waiting"),
  };
}

export function removeWaiting(state: PlanState, id: string): PlanState {
  return {
    ...state,
    slots: state.slots.filter((slot) => slot.id !== id || slot.status !== "waiting"),
  };
}

export interface PlanSlotPatch {
  title?: string;
  titleSource?: PlanTitleSource;
  expectedText?: string;
  text?: string;
  at?: string;
}

/**
 * Edit a saved plan in place. Changing the time of a finished slot reschedules
 * it as waiting; editing the text of a waiting slot keeps its original time.
 */
export function updateSlot(
  state: PlanState,
  id: string,
  patch: PlanSlotPatch,
  now: number,
): PlanState {
  const current = state.slots.find((slot) => slot.id === id);
  if (!current) throw new Error("missing");
  if (current.status === "uncertain") throw new Error("changed");
  if (patch.titleSource === "auto") {
    if (typeof patch.expectedText !== "string" || !patch.title?.trim() ||
        patch.text !== undefined || patch.at !== undefined) throw new Error("auto_patch");
    if (current.status !== "waiting") throw new Error("not_waiting");
    if (current.text !== patch.expectedText) throw new Error("stale");
    if (current.titleSource === "manual" || (!current.titleSource && current.title)) throw new Error("manual");
    const title = patch.title.trim().slice(0, PLAN_TITLE_MAX);
    return {
      ...state,
      slots: state.slots.map((slot) => slot === current ? { ...slot, title, titleSource: "auto" } : slot),
    };
  }
  if (patch.expectedText !== undefined) throw new Error("auto_patch");
  const body = patch.text === undefined ? current.text : patch.text.trim();
  if (!body) throw new Error("empty");
  if (body.length > PLAN_TEXT_MAX) throw new Error("long");
  const title = patch.title === undefined
    ? current.title
    : patch.title.trim().slice(0, PLAN_TITLE_MAX);
  let at = current.at;
  let status = current.status;
  if (patch.at !== undefined) {
    const due = Date.parse(patch.at);
    if (!Number.isFinite(due)) throw new Error("time");
    const previousDue = Date.parse(current.at);
    const changed = !Number.isFinite(previousDue) || new Date(due).toISOString() !== new Date(previousDue).toISOString();
    if (changed) {
      if (due < now - PLAN_GRACE_MS) throw new Error("past");
      const waitingOthers = state.slots.filter((slot) => slot.status === "waiting" && slot.id !== id).length;
      if (current.status !== "waiting" && waitingOthers >= PLAN_WAITING_MAX) throw new Error("full");
      at = new Date(due).toISOString();
      status = "waiting";
    }
  }
  return {
    ...state,
    slots: state.slots.map((slot) => (
      slot.id === id
        ? { ...slot, ...(patch.title === undefined ? {} : { title, titleSource: patch.titleSource ?? "manual" }), text: body, at, status }
        : slot
    )),
  };
}

export function addSlot(
  state: PlanState,
  text: string,
  at: string,
  now: number,
  id: string,
  title = "",
  titleSource?: PlanTitleSource,
): PlanState {
  const body = text.trim();
  if (!body) throw new Error("empty");
  if (body.length > PLAN_TEXT_MAX) throw new Error("long");
  const due = Date.parse(at);
  if (!Number.isFinite(due)) throw new Error("time");
  if (due < now - PLAN_GRACE_MS) throw new Error("past");
  const pending = state.slots.filter((slot) => slot.status === "waiting");
  if (pending.length >= PLAN_WAITING_MAX) throw new Error("full");
  const cleanTitle = title.trim().slice(0, PLAN_TITLE_MAX);
  const slot: PlanSlot = {
    id,
    ...(cleanTitle ? { title: cleanTitle } : {}),
    titleSource: titleSource ?? (cleanTitle ? "manual" : "fallback"),
    text: body,
    at: new Date(due).toISOString(),
    status: "waiting",
  };
  const unresolved = state.slots.filter(item => item.status === "uncertain");
  const finished = state.slots.filter(item => item.status !== "waiting" && item.status !== "uncertain").slice(-PLAN_HISTORY_MAX);
  return {
    ...state,
    on: state.on || (pending.length === 0 && unresolved.length === 0),
    slots: [...finished, ...unresolved, ...pending, slot],
  };
}

/**
 * Restart only records misses and busy slots. A slot still inside the grace window stays waiting,
 * so the timer can send it. It is not marked sent here.
 */
export function settleOnResume(state: PlanState, now: number, busy: boolean): PlanState {
  if (!state.on) return state;
  return {
    ...state,
    slots: state.slots.map((slot) => {
      const action = dueAction(slot, now, busy);
      if (action === "miss") return { ...slot, status: "missed" as const };
      if (action === "busy") return { ...slot, status: "busy" as const };
      return slot;
    }),
  };
}

export function nextWaiting(state: PlanState): PlanSlot | null {
  if (!state.on) return null;
  const waiting = state.slots
    .filter((slot) => slot.status === "waiting" && Number.isFinite(slotDueMs(slot)))
    .sort((a, b) => slotDueMs(a) - slotDueMs(b));
  return waiting[0] ?? null;
}
