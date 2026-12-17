/** Extra is a per-session loop. It sends one ordinary prompt after a platform
 * training task leaves Running. It does not parse the project document. */

export const EXTRA_POLL_MS = 30 * 60 * 1000;
export const EXTRA_STATUS_TIMEOUT_MS = 20_000;
export const EXTRA_LOG_TAIL_CHARS = 4_000;
export const EXTRA_BLOB_CHARS = 12_000;
export const EXTRA_MAX_TASKS = 4;
export const EXTRA_MAX_ROUNDS = 30;

const RUNNING = new Set(["pending", "ready", "running"]);
const TERMINAL = new Set(["succeeded", "succeed", "success", "failed", "canceled", "cancelled", "cancel"]);
const TASK_LABEL = /(?:task(?:_?id)?|任务)\s*[`"':=：\s#]*([0-9a-f]{12,20})(?![0-9a-f])/gi;
const CREATED_LABEL = /任务[^\n0-9a-f]{0,12}([0-9a-f]{12,20})(?![0-9a-f])/gi;
const STATUS_CMD = /(?<![A-Za-z0-9_])status\s+([0-9a-f]{12,20})(?![0-9a-f])/gi;
const STATE_WORD = "pending|ready|running|succeeded|failed|canceled|cancelled";
const STATE_BEFORE = new RegExp(`(?:${STATE_WORD})\\s*[：:，,\\s]*([0-9a-f]{12,20})(?![0-9a-f])`, "gi");
const STATE_AFTER = new RegExp(`(?<![0-9a-f])([0-9a-f]{12,20})(?![0-9a-f])\\s*[：:，,\\s]*(?:${STATE_WORD})\\b`, "gi");
const CODE_HOME_MENTION = /(?<![A-Za-z0-9._~+/-])@?(code\/home\/[A-Za-z0-9._~+/-]+)/g;
const DIR_PATH = /\/(?:home|dataset)\/[A-Za-z0-9._~/+-]+/g;

export type TrainPhase = "running" | "terminal" | "unknown";
export type ExtraPhase = "off" | "idle" | "watching" | "query-error" | "sent" | "missing-credentials";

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
  manifestPath: string;
  projectName: string;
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
    manifestPath: "",
    projectName: "",
  };
}

export interface PlatformFields {
  token: string;
  clusterId: string;
  spaceId: string;
  projectName: string;
}

/** Accept a project's platform block. Placeholder tokens and incomplete rows are refused. */
export function platformFromRecord(record: unknown, directoryName: string): PlatformFields | null {
  if (!record || typeof record !== "object") return null;
  const row = record as {
    project?: { name?: unknown };
    platform?: { token?: unknown; cluster_id?: unknown; space_id?: unknown };
  };
  const token = typeof row.platform?.token === "string" ? row.platform.token.trim() : "";
  const clusterId = typeof row.platform?.cluster_id === "string" ? row.platform.cluster_id.trim() : "";
  const spaceId = typeof row.platform?.space_id === "string" ? row.platform.space_id.trim() : "";
  if (!token || token.startsWith("<") || token.includes("\n") || !clusterId || !spaceId) return null;
  const named = typeof row.project?.name === "string" ? row.project.name.trim() : "";
  return { token, clusterId, spaceId, projectName: named || directoryName };
}

export function scrubSecret(text: string, secret: string): string {
  const value = secret.trim();
  if (value.length < 8) return text;
  return text.split(value).join("[redacted]");
}

export function candidateDirs(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(DIR_PATH)) {
    const path = match[0].replace(/[),.;:'"`]+$/g, "");
    if (!path || path.includes("..") || seen.has(path)) continue;
    seen.add(path);
    found.push(path);
  }
  return found;
}

/** Latest project directory in the turn that has a `.manifest.json`. */
export function locateManifest(text: string, hasManifest: (manifestPath: string) => boolean): string {
  const dirs = candidateDirs(text);
  for (let index = dirs.length - 1; index >= 0; index -= 1) {
    let dir = dirs[index];
    for (let hop = 0; hop < 8; hop += 1) {
      const manifest = `${dir}/.manifest.json`;
      if (hasManifest(manifest)) return manifest;
      const slash = dir.lastIndexOf("/");
      if (slash <= 0) break;
      const parent = dir.slice(0, slash);
      if (parent === "/home" || parent === "/dataset" || parent === dir) break;
      dir = parent;
    }
  }
  return "";
}

export function markMissingCredentials(state: ExtraState, note: string): ExtraState {
  return {
    ...state,
    watching: [],
    inflight: [],
    phase: "missing-credentials",
    note,
  };
}

/** `@code/home/<project>` becomes that login's real directory before the manifest walk. */
export function expandCodeHomeMentions(text: string, toReal: (virtualPath: string) => string): string {
  return text.replace(CODE_HOME_MENTION, (mention, virtualPath: string) => {
    const real = toReal(virtualPath).trim();
    if (!real || real === virtualPath || real.includes("..")) return mention;
    return real;
  });
}

export function extractTaskIds(text: string): string[] {
  const found: { index: number; id: string }[] = [];
  const seen = new Set<string>();
  const add = (index: number, id: string) => {
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ index, id: key });
  };
  for (const pattern of [TASK_LABEL, CREATED_LABEL, STATUS_CMD, STATE_BEFORE, STATE_AFTER]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (match[1] && match.index !== undefined) add(match.index, match[1]);
    }
  }
  found.sort((left, right) => left.index - right.index);
  return found.map((item) => item.id);
}

function statusLine(snapshot: StatusSnapshot | undefined): string {
  if (!snapshot) return "";
  const lines = snapshot.stdout.split("\n").map((row) => row.trim()).filter(Boolean);
  const labeled = lines.find((line) => /状态|state|status|错误|error/i.test(line));
  const line = labeled ?? lines[0] ?? "";
  return `exit ${snapshot.exitCode} ${line}`.trim().slice(0, 160);
}

function labeledState(text: string): string {
  const quoted = text.match(/"(?:state|status)"\s*:\s*"([^"]+)"/i)?.[1];
  if (quoted) return quoted;
  const plain = text.match(/(?:状态|state|status)\s*[:：]\s*([A-Za-z\u4e00-\u9fff]+)/i)?.[1] ?? "";
  const cn: Record<string, string> = {
    运行中: "running",
    运行: "running",
    成功: "succeeded",
    失败: "failed",
    已取消: "canceled",
    取消: "canceled",
    等待: "pending",
    就绪: "ready",
  };
  return cn[plain] ?? plain;
}

function unknownNote(ids: readonly string[], statuses: Record<string, StatusSnapshot>): string {
  const bits = ids.map((id) => {
    const line = statusLine(statuses[id]);
    return line ? `${id} ${line}` : id;
  });
  return `${bits.join("；")} 查不到训练状态，不会自动发送`;
}

export function newestTaskIds(text: string, sent: readonly string[]): string[] {
  const done = new Set(sent.map((id) => id.toLowerCase()));
  return extractTaskIds(text).filter((id) => !done.has(id)).slice(-EXTRA_MAX_TASKS);
}

function topState(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    const name = key.toLowerCase();
    if ((name === "state" || name === "status") && typeof child === "string") return child;
  }
  for (const key of ["task", "data", "result"]) {
    const nested = topState(record[key]);
    if (nested) return nested;
  }
  return "";
}

export function classifyTrainStatus(stdout: string, exitCode: number): TrainPhase {
  const text = stdout.trim();
  if (!text) return "unknown";
  let token = "";
  try {
    token = topState(JSON.parse(text) as unknown);
  } catch {
    token = labeledState(text);
  }
  if (!token) return "unknown";
  void exitCode;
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
  const row = message as { role?: string; command?: unknown; output?: unknown; content?: unknown };
  if (row.role === "bashExecution") {
    const command = typeof row.command === "string" ? row.command : "";
    const output = typeof row.output === "string" ? row.output : "";
    return [command, output].filter(Boolean).join("\n");
  }
  const content = row.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (!block || typeof block !== "object") return "";
    const part = block as { type?: string; text?: string };
    if (part.type === "thinking" || typeof part.text !== "string") return "";
    return part.text;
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
    .filter((message) => message.role === "assistant" || message.role === "toolResult" || message.role === "bashExecution")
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
    manifestPath: "",
    projectName: "",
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
  const finished: string[] = [];
  for (const id of fresh) {
    const row = statuses[id];
    const phase = row ? classifyTrainStatus(row.stdout, row.exitCode) : "unknown";
    if (phase === "running") running.push(id);
    else if (phase === "terminal") finished.push(id);
    else unknown.push(id);
  }
  if (running.length > 0) {
    return {
      ...state,
      watching: running.slice(-EXTRA_MAX_TASKS),
      inflight: [],
      phase: "watching",
      note: "在等训练结束",
    };
  }
  const dropFinished = state.phase === "query-error";
  const watching = [...new Set([
    ...state.watching.filter((id) => !state.sent.includes(id) && !unknown.includes(id) && !(dropFinished && finished.includes(id))),
    ...unknown,
  ])].slice(-EXTRA_MAX_TASKS);
  if (watching.length === 0) {
    return { ...state, watching, inflight: [], phase: "idle", note: "这一轮没有在跑的训练" };
  }
  if (unknown.length > 0) {
    return { ...state, watching, inflight: [], phase: "query-error", note: unknownNote(unknown, statuses) };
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
  const runningIds = ids.filter((_, index) => phases[index] === "running");
  const unknownIds = ids.filter((_, index) => phases[index] === "unknown");
  if (runningIds.length > 0) {
    return {
      state: { ...state, watching: runningIds, inflight: [], phase: "watching", note: "在等训练结束" },
      send: null,
    };
  }
  if (unknownIds.length > 0) {
    return {
      state: { ...state, phase: "query-error", note: unknownNote(unknownIds, input.statuses) },
      send: null,
    };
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
