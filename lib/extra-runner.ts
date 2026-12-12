import { execFile } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  EXTRA_POLL_MS,
  EXTRA_STATUS_TIMEOUT_MS,
  classifyTrainStatus,
  commitSent,
  newestTaskIds,
  parseSessionLines,
  planArm,
  planTick,
  rememberGoal,
  setExtraEnabled,
  type ExtraState,
  type StatusSnapshot,
} from "./extra-loop";
import { readExtra, readSessionTail, writeExtra } from "./extra-store";
import { getRpcSession, startRpcSession } from "./rpc-manager";
import { fileIsUnder, sessionsStoreRoot } from "./web-admin-scope";

const armed = new Map<string, { file: string; due: number }>();
const sending = new Set<string>();
let timer: ReturnType<typeof setInterval> | null = null;
let resumed = false;

function aiArgs(kind: "status" | "logs", taskId: string): string[] {
  const args = ["train", kind];
  const cluster = process.env.AI_CLUSTER_ID?.trim();
  const space = process.env.AI_SPACE_ID?.trim();
  if (cluster) args.push("--cluster-id", cluster);
  if (space) args.push("--space-id", space);
  if (kind === "status") args.push("--json");
  args.push(taskId);
  return args;
}

function runAi(kind: "status" | "logs", taskId: string): Promise<{ exitCode: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      "ai-cli",
      aiArgs(kind, taskId),
      { timeout: EXTRA_STATUS_TIMEOUT_MS, maxBuffer: 2_000_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        const code = typeof (error as { code?: unknown } | null)?.code === "number"
          ? (error as { code: number }).code
          : (error ? 1 : 0);
        const out = String(stdout ?? "");
        const err = String(stderr ?? "").trim();
        resolve({ exitCode: code, stdout: code === 0 ? out : `${out}\n${err}`.trim() });
      },
    );
  });
}

async function queryStatuses(ids: readonly string[]): Promise<Record<string, StatusSnapshot>> {
  const rows = await Promise.all(ids.map(async (id) => [id, await runAi("status", id)] as const));
  return Object.fromEntries(rows);
}

function ensureTimer(): void {
  if (timer) return;
  timer = setInterval(() => {
    void pollDue();
  }, EXTRA_POLL_MS);
  timer.unref?.();
}

function arm(sessionId: string, file: string, due: number): void {
  armed.set(sessionId, { file, due });
  ensureTimer();
}

export function forgetExtra(sessionId: string): void {
  armed.delete(sessionId);
  if (armed.size === 0 && timer) {
    clearInterval(timer);
    timer = null;
  }
}

function sessionBusy(sessionId: string): boolean {
  const session = getRpcSession(sessionId);
  return Boolean(session?.isAlive() && session.isRunning());
}

async function deliver(sessionId: string, file: string, message: string): Promise<void> {
  const existing = getRpcSession(sessionId);
  const session = existing?.isAlive()
    ? existing
    : (await startRpcSession(sessionId, file, undefined)).session;
  if (session.isRunning()) throw new Error("busy");
  await session.send({ type: "prompt", message });
}

async function tick(sessionId: string, file: string): Promise<void> {
  if (sending.has(sessionId)) return;
  const state = readExtra(file, sessionId);
  if (!state.on) {
    forgetExtra(sessionId);
    return;
  }
  const ids = (state.inflight.length > 0 ? state.inflight : state.watching).slice(0, 4);
  if (ids.length === 0) {
    forgetExtra(sessionId);
    return;
  }
  const tail = readSessionTail(file);
  const summary = parseSessionLines(tail.split("\n")).summary;
  const statuses = await queryStatuses(ids);
  const terminal = ids.every((id) => {
    const row = statuses[id];
    return row ? classifyTrainStatus(row.stdout, row.exitCode) === "terminal" : false;
  });
  const logs: Record<string, string> = {};
  if (terminal && !sessionBusy(sessionId)) {
    await Promise.all(ids.map(async (id) => {
      try {
        const log = await runAi("logs", id);
        logs[id] = log.exitCode === 0 ? log.stdout : "";
      } catch {
        logs[id] = "";
      }
    }));
  }
  const planned = planTick({
    state,
    busy: sessionBusy(sessionId),
    tail,
    summary,
    statuses,
    logs,
  });
  if (!planned.send) {
    writeExtra(file, planned.state);
    if (!planned.state.on || planned.state.watching.length === 0) forgetExtra(sessionId);
    return;
  }
  sending.add(sessionId);
  writeExtra(file, planned.state);
  try {
    await deliver(sessionId, file, planned.send);
    const ended = ids.map((id) => {
      const row = statuses[id];
      return row ? classifyTrainStatus(row.stdout, row.exitCode) : "unknown";
    }).join(",");
    writeExtra(file, commitSent(planned.state, ids, ended, new Date().toISOString()));
    forgetExtra(sessionId);
  } catch (error) {
    const current = readExtra(file, sessionId);
    writeExtra(file, {
      ...current,
      inflight: [],
      phase: "query-error",
      note: error instanceof Error && error.message === "busy"
        ? "会话正忙，下个半小时再看"
        : "自动发送没有发出",
    });
  } finally {
    sending.delete(sessionId);
  }
}

async function pollDue(): Promise<void> {
  const now = Date.now();
  for (const [sessionId, row] of [...armed.entries()]) {
    if (row.due > now) continue;
    row.due = now + EXTRA_POLL_MS;
    try {
      await tick(sessionId, row.file);
    } catch (error) {
      console.error("[pi-web] extra tick failed:", error instanceof Error ? error.message : error);
    }
  }
}

export async function onExtraTurnComplete(sessionId: string): Promise<void> {
  const session = getRpcSession(sessionId);
  const file = session?.sessionFile;
  if (!file) return;
  const state = readExtra(file, sessionId);
  if (!state.on) return;
  const { turnText } = parseSessionLines(readSessionTail(file).split("\n"));
  const fresh = newestTaskIds(turnText, [...state.sent, ...state.inflight]);
  const statuses = fresh.length > 0 ? await queryStatuses(fresh) : {};
  const next = planArm(state, turnText, statuses);
  writeExtra(file, next);
  if (next.watching.length > 0) arm(sessionId, file, Date.now() + EXTRA_POLL_MS);
  else forgetExtra(sessionId);
}

export function rememberExtraGoal(sessionFile: string, sessionId: string, message: string): void {
  const state = readExtra(sessionFile, sessionId);
  const next = rememberGoal(state, message);
  if (next !== state) writeExtra(sessionFile, next);
}

export function applyExtraSwitch(sessionFile: string, sessionId: string, on: boolean): ExtraState {
  const next = { ...setExtraEnabled(readExtra(sessionFile, sessionId), on), sessionId };
  writeExtra(sessionFile, next);
  if (!on) forgetExtra(sessionId);
  return next;
}

function walkExtraFiles(dir: string, depth: number, out: string[]): void {
  if (depth > 4) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const path = join(dir, name);
    let isDir = false;
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      walkExtraFiles(path, depth + 1, out);
      continue;
    }
    if (name.endsWith(".jsonl.extra.json")) out.push(path);
  }
}

export function resumeExtraLoops(): void {
  if (resumed) return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  resumed = true;
  const root = sessionsStoreRoot();
  const files: string[] = [];
  if (fileIsUnder(root, root)) walkExtraFiles(root, 0, files);
  for (const extraFile of files) {
    if (!extraFile.endsWith(".jsonl.extra.json")) continue;
    const sessionFile = extraFile.slice(0, -".extra.json".length);
    if (!fileIsUnder(sessionFile, root)) continue;
    const state = readExtra(sessionFile, "");
    if (!state.on || (state.watching.length === 0 && state.inflight.length === 0) || !state.sessionId) continue;
    arm(state.sessionId, sessionFile, 0);
  }
  if (armed.size > 0) void pollDue();
}
