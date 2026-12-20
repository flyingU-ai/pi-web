import { execFile } from "node:child_process";
import { readdirSync, type Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";
import { lexicalAdminCodePath } from "./admin-path-gate";
import {
  EXTRA_POLL_MS,
  EXTRA_STATUS_TIMEOUT_MS,
  classifyTrainStatus,
  commitSent,
  expandCodeHomeMentions,
  markMissingCredentials,
  newestTaskIds,
  parseSessionLines,
  planArm,
  planTick,
  rememberGoal,
  scrubSecret,
  setExtraEnabled,
  type ExtraState,
  type StatusSnapshot,
} from "./extra-loop";
import { manifestFromText, readExtra, readPlatform, readSessionTail, writeExtra, type PlatformCreds } from "./extra-store";
import { getRpcSession, startRpcSession } from "./rpc-manager";
import { adminFromSessionFile, fileIsUnder, sessionsStoreRoot, warehouseRoot } from "./web-admin-scope";

const armed = new Map<string, { file: string; due: number }>();
const sending = new Set<string>();
let timer: ReturnType<typeof setInterval> | null = null;
let resumed = false;

function runAi(kind: "status" | "logs", taskId: string, creds: PlatformCreds): Promise<{ exitCode: number; stdout: string }> {
  const args = ["train", kind];
  if (kind === "status") args.push("--json");
  args.push(taskId);
  const env = {
    ...process.env,
    AI_TOKEN: creds.token,
    AI_CLUSTER_ID: creds.clusterId,
    AI_SPACE_ID: creds.spaceId,
  };
  return new Promise((resolve) => {
    execFile(
      "ai-cli",
      args,
      { env, timeout: EXTRA_STATUS_TIMEOUT_MS, maxBuffer: 2_000_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        const code = typeof (error as { code?: unknown } | null)?.code === "number"
          ? (error as { code: number }).code
          : (error ? 1 : 0);
        const out = scrubSecret(String(stdout ?? ""), creds.token);
        const err = scrubSecret(String(stderr ?? ""), creds.token).trim();
        resolve({ exitCode: code, stdout: code === 0 ? out : `${out}\n${err}`.trim() });
      },
    );
  });
}

async function queryStatuses(ids: readonly string[], creds: PlatformCreds): Promise<Record<string, StatusSnapshot>> {
  const rows = await Promise.all(ids.map(async (id) => [id, await runAi("status", id, creds)] as const));
  return Object.fromEntries(rows);
}

function withRealCodeHome(text: string, sessionFile: string): string {
  const admin = adminFromSessionFile(sessionFile);
  const warehouse = warehouseRoot();
  if (!admin || !warehouse) return text;
  return expandCodeHomeMentions(text, (virtualPath) => lexicalAdminCodePath(join(warehouse, virtualPath), admin));
}

function credentialsFor(state: ExtraState, text: string): { creds: PlatformCreds; manifestPath: string } | null {
  const manifestPath = manifestFromText(text, state.manifestPath);
  if (!manifestPath) return null;
  const creds = readPlatform(manifestPath);
  if (!creds) return null;
  return { creds, manifestPath };
}

function missingNote(text: string, remembered: string): string {
  const manifestPath = manifestFromText(text, remembered);
  if (!manifestPath) return "没有找到项目 .manifest.json，不会自动发送";
  const name = basename(dirname(manifestPath));
  return `${name} 的 .manifest.json 缺 platform 凭证，不会自动发送`;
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
  const tail = withRealCodeHome(readSessionTail(file), file);
  const parsed = parseSessionLines(tail.split("\n"));
  const fresh = state.inflight.length > 0
    ? []
    : newestTaskIds(tail, [...state.sent, ...state.inflight]);
  const ids = (state.inflight.length > 0
    ? state.inflight
    : [...new Set([...state.watching, ...fresh])]).slice(-4);
  if (ids.length === 0) {
    forgetExtra(sessionId);
    return;
  }
  const found = credentialsFor(state, tail);
  if (!found) {
    writeExtra(file, markMissingCredentials(state, missingNote(tail, state.manifestPath)));
    forgetExtra(sessionId);
    return;
  }
  const creds = found.creds;
  const withProject = {
    ...state,
    manifestPath: found.manifestPath,
    projectName: creds.projectName,
  };
  const statuses = await queryStatuses(ids, creds);
  const current = fresh.length > 0 && state.inflight.length === 0
    ? planArm(withProject, tail, statuses)
    : withProject;
  const watchIds = (current.inflight.length > 0 ? current.inflight : current.watching).slice(0, 4);
  if (watchIds.length === 0) {
    writeExtra(file, current);
    forgetExtra(sessionId);
    return;
  }
  const terminal = watchIds.every((id) => {
    const row = statuses[id];
    return row ? classifyTrainStatus(row.stdout, row.exitCode) === "terminal" : false;
  });
  const logs: Record<string, string> = {};
  if (terminal && !sessionBusy(sessionId)) {
    await Promise.all(watchIds.map(async (id) => {
      try {
        const log = await runAi("logs", id, creds);
        logs[id] = log.exitCode === 0 ? scrubSecret(log.stdout, creds.token) : "";
      } catch {
        logs[id] = "";
      }
    }));
  }
  const planned = planTick({
    state: current,
    busy: sessionBusy(sessionId),
    tail,
    summary: parsed.summary,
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
    await deliver(sessionId, file, scrubSecret(planned.send, creds.token));
    const ended = watchIds.map((id) => {
      const row = statuses[id];
      return row ? classifyTrainStatus(row.stdout, row.exitCode) : "unknown";
    }).join(",");
    writeExtra(file, commitSent(planned.state, watchIds, ended, new Date().toISOString()));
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
  const tail = withRealCodeHome(readSessionTail(file), file);
  const { turnText } = parseSessionLines(tail.split("\n"));
  const fresh = newestTaskIds(tail, [...state.sent, ...state.inflight]);
  const found = credentialsFor(state, `${turnText}\n${tail}`);
  if (fresh.length > 0 && !found) {
    writeExtra(file, markMissingCredentials(state, missingNote(`${turnText}\n${tail}`, state.manifestPath)));
    forgetExtra(sessionId);
    return;
  }
  const statuses = fresh.length > 0 && found ? await queryStatuses(fresh, found.creds) : {};
  const next = planArm(state, tail, statuses);
  if (found) {
    next.manifestPath = found.manifestPath;
    next.projectName = found.creds.projectName;
  }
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

function collectExtraFiles(dir: string, depth: number, out: string[]): void {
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
      collectExtraFiles(path, depth + 1, out);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".jsonl.extra.json")) out.push(path);
  }
}

/** Session records live in `<sessions>/<login>/pi`. Do not follow links into terminal data or skills. */
function walkExtraFiles(root: string, out: string[]): void {
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    collectExtraFiles(join(root, entry.name, "pi"), 0, out);
  }
}

export function resumeExtraLoops(): void {
  if (resumed) return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  resumed = true;
  const root = sessionsStoreRoot();
  const files: string[] = [];
  if (fileIsUnder(root, root)) walkExtraFiles(root, files);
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
