/** Extra is a per-session loop. It sends one ordinary prompt after a platform
 * training task leaves Running. It does not parse the project document. */

export const EXTRA_POLL_MS = 30 * 60 * 1000;
export const EXTRA_STATUS_TIMEOUT_MS = 20_000;
export const EXTRA_LOG_TAIL_CHARS = 4_000;
export const EXTRA_BLOB_CHARS = 12_000;
export const EXTRA_MAX_TASKS = 4;
export const EXTRA_MAX_ROUNDS = 30;

const RUNNING = new Set(["pending", "ready", "running"]);
const TERMINAL = new Set(["succeeded", "failed", "canceled", "cancelled"]);
const TASK_LABEL = /(?:task(?:_?id)?|任务)\s*[`"':=：\s#]*([0-9a-f]{16,17})(?![0-9a-f])/gi;

export type TrainPhase = "running" | "terminal" | "unknown";
export type ExtraPhase = "off" | "idle" | "watching" | "query-error" | "sent";

export interface ExtraRound {
  taskIds: string[];
  sentAt: string;
  ended: string;
}

export interface ExtraState {
  on: boolean;
  sessionId: string;
  goal: string;
  watching: string[];
  sent: string[];
  inflight: string[];
  phase: ExtraPhase;
  note: string;
  rounds: ExtraRound[];
}

export interface StatusSnapshot {
  exitCode: number;
  stdout: string;
}

export function emptyExtra(sessionId: string): ExtraState {
  return {
    on: false,
    sessionId,
    goal: "",
    watching: [],
    sent: [],
    inflight: [],
    phase: "off",
    note: "",
    rounds: [],
  };
}

export function extractTaskIds(text: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(TASK_LABEL)) {
    const id = match[1].toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function newestTaskIds(text: string, sent: readonly string[]): string[] {
  const done = new Set(sent.map((id) => id.toLowerCase()));
  return extractTaskIds(text).filter((id) => !done.has(id)).slice(-EXTRA_MAX_TASKS);
}

function topState(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const record = value as Record<string, unknown>;
  for (const key of ["state", "status"]) {
    if (typeof record[key] === "string") return record[key];
  }
  for (const key of ["task", "data", "result"]) {
    const nested = topState(record[key]);
    if (nested) return nested;
  }
  return "";
}

export function classifyTrainStatus(stdout: string, exitCode: number): TrainPhase {
  if (exitCode !== 0) return "unknown";
  const text = stdout.trim();
  if (!text) return "unknown";
  let token = "";
  try {
    token = topState(JSON.parse(text) as unknown);
  } catch {
    token = text.match(/"(?:state|status)"\s*:\s*"([^"]+)"/i)?.[1] ?? "";
  }
  const key = token.trim().toLowerCase();
  if (TERMINAL.has(key)) return "terminal";
  if (RUNNING.has(key)) return "running";
  return "unknown";
}

export function clipHead(text: string, max = EXTRA_BLOB_CHARS): string {
  const value = text.trim();
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n…`;
}

export function clipTail(text: string, max = EXTRA_LOG_TAIL_CHARS): string {
  const value = text.trim();
  if (value.length <= max) return value;
  return `…\n${value.slice(value.length - max)}`;
}

export function formatRecord(parts: { id: string; status: string; log: string }[]): string {
  return parts.map((part) => [
    `任务 ${part.id}`,
    "状态：",
    clipTail(part.status, 2_000) || "（没有状态输出）",
    "日志：",
    clipTail(part.log) || "（没有日志）",
  ].join("\n")).join("\n\n");
}

export function buildContinuation(input: { goal: string; record: string; summary: string }): string {
  const goal = clipHead(input.goal) || "（还没有项目目标）";
  const record = clipHead(input.record, EXTRA_BLOB_CHARS) || "（没有实验记录）";
  const summary = clipHead(input.summary) || "（上一条没有文字总结）";
  return [
    "你的项目目标：",
    goal,
    "",
    "本轮实验记录：",
    record,
    "",
    "上一轮总结：",
    summary,
    "",
    "对照项目目标总结。没达到就继续实验，达到了就停止。",
  ].join("\n");
}

export function continuationLanded(text: string, taskIds: string[]): boolean {
  if (!text.includes("对照项目目标总结")) return false;
  const haystack = text.toLowerCase();
  return taskIds.every((id) => haystack.includes(id.toLowerCase()));
}

export function messagePlainText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (!block || typeof block !== "object") return "";
    const row = block as { type?: string; text?: string };
    if (row.type === "thinking" || typeof row.text !== "string") return "";
    return row.text;
  }).filter(Boolean).join("\n");
}

export function parseSessionLines(lines: readonly string[]): { summary: string; turnText: string } {
  const messages: { role: string; text: string }[] = [];
  for (const line of lines) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const row = entry as { type?: string; message?: { role?: string } };
    if (row.type !== "message" || !row.message?.role) continue;
    const text = messagePlainText(row.message);
    if (!text) continue;
    messages.push({ role: row.message.role, text });
  }
  let lastUser = -1;
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role === "user") lastUser = index;
  }
  const after = messages.slice(lastUser + 1);
  let summary = "";
  for (let index = after.length - 1; index >= 0; index -= 1) {
    if (after[index].role === "assistant") {
      summary = after[index].text;
      break;
    }
  }
  const turnText = after
    .filter((message) => message.role === "assistant" || message.role === "toolResult")
    .map((message) => message.text)
    .join("\n");
  return { summary, turnText };
}

export function commitSent(state: ExtraState, ids: readonly string[], ended: string, sentAt: string): ExtraState {
  const sent = [...state.sent];
  for (const id of ids) {
    if (!sent.includes(id)) sent.push(id);
  }
  const done = new Set(ids);
  return {
    ...state,
    sent,
    watching: state.watching.filter((id) => !done.has(id)),
    inflight: [],
    phase: "sent",
    note: "",
    rounds: [...state.rounds, { taskIds: [...ids], sentAt, ended }].slice(-EXTRA_MAX_ROUNDS),
  };
}

export function setExtraEnabled(state: ExtraState, on: boolean): ExtraState {
  if (!on) {
    return {
      ...state,
      on: false,
      watching: [],
      inflight: [],
      phase: "off",
      note: "",
    };
  }
  if (state.on) return state;
  return {
    ...state,
    on: true,
    goal: "",
    watching: [],
    inflight: [],
    phase: "idle",
    note: "",
  };
}

export function rememberGoal(state: ExtraState, message: string): ExtraState {
  const goal = message.trim();
  if (!state.on || state.goal.trim() || !goal) return state;
  return { ...state, goal };
}

export function planArm(
  state: ExtraState,
  turnText: string,
  statuses: Record<string, StatusSnapshot>,
): ExtraState {
  if (!state.on) return state;
  const fresh = newestTaskIds(turnText, [...state.sent, ...state.inflight]);
  const running: string[] = [];
  const unknown: string[] = [];
  for (const id of fresh) {
    const row = statuses[id];
    const phase = row ? classifyTrainStatus(row.stdout, row.exitCode) : "unknown";
    if (phase === "running") running.push(id);
    else if (phase === "unknown") unknown.push(id);
  }
  const watching = [...new Set([
    ...state.watching.filter((id) => !state.sent.includes(id)),
    ...running,
    ...unknown,
  ])].slice(-EXTRA_MAX_TASKS);
  if (watching.length === 0) {
    return { ...state, watching, phase: "idle", note: "这一轮没有在跑的训练" };
  }
  if (unknown.length > 0) {
    return { ...state, watching, phase: "query-error", note: "查不到训练状态，不会自动发送" };
  }
  return { ...state, watching, phase: "watching", note: "在等训练结束" };
}

export function planTick(input: {
  state: ExtraState;
  busy: boolean;
  tail: string;
  summary: string;
  statuses: Record<string, StatusSnapshot>;
  logs: Record<string, string>;
  sentAt?: string;
}): { state: ExtraState; send: string | null } {
  const state = input.state;
  if (!state.on) {
    return {
      state: { ...state, watching: [], inflight: [], phase: "off", note: "" },
      send: null,
    };
  }
  const ids = (state.inflight.length > 0 ? state.inflight : state.watching).slice(0, EXTRA_MAX_TASKS);
  if (ids.length === 0) {
    return { state: { ...state, phase: "idle" }, send: null };
  }
  if (continuationLanded(input.tail, ids)) {
    return {
      state: commitSent(state, ids, "landed", input.sentAt ?? new Date().toISOString()),
      send: null,
    };
  }
  if (input.busy) {
    return { state: { ...state, phase: "watching", note: "会话正忙，下个半小时再看" }, send: null };
  }
  const phases = ids.map((id) => {
    const row = input.statuses[id];
    if (!row) return "unknown" as const;
    return classifyTrainStatus(row.stdout, row.exitCode);
  });
  if (phases.some((phase) => phase === "unknown")) {
    return { state: { ...state, phase: "query-error", note: "查不到训练状态，不会自动发送" }, send: null };
  }
  if (phases.some((phase) => phase === "running")) {
    return { state: { ...state, phase: "watching", note: "在等训练结束" }, send: null };
  }
  const record = formatRecord(ids.map((id) => ({
    id,
    status: input.statuses[id]?.stdout ?? "",
    log: input.logs[id] ?? "",
  })));
  return {
    state: { ...state, inflight: ids, phase: "watching", note: "正在发送" },
    send: buildContinuation({ goal: state.goal, record, summary: input.summary }),
  };
}
