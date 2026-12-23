import { constants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

export type Observation = {
  available: boolean;
  status: string;
  observedAt: number;
  counts: Record<string, number>;
  alerts: string[];
  total: number;
};

type Snapshot = Record<string, unknown>;
const MAX_BYTES = 64 * 1024;
const STALE_MS = 60_000; // Four missed watch413 polls, independent of its 900 s stall timer.
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const PHASES = new Set(["PREFLIGHT", "RECOVERING", "RUNNING", "BLOCKED", "FINISHED_WITH_REVIEW"]);
const STATES = new Set([
  "PENDING", "VISUAL", "SEALED", "SENDING", "VERIFIED", "NEEDS_REVIEW", "DENSE_REVIEW",
  "INCOMPLETE", "INVALID_OUTPUT", "PROOF_MISMATCH",
]);

function object(value: unknown): value is Snapshot {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// undefined = absent; null = present but unsafe, unreadable or malformed.
async function snapshot(dir: FileHandle, name: "health.json" | "progress.json"): Promise<Snapshot | null | undefined> {
  const path = `/proc/self/fd/${dir.fd}/${name}`;
  try {
    const entry = await fs.lstat(path);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > MAX_BYTES) return null;
    const file = await fs.open(path, READ);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > MAX_BYTES) return null;
      const { buffer, bytesRead } = await file.read(Buffer.alloc(stat.size), 0, stat.size, 0);
      const after = await file.stat();
      if (bytesRead !== stat.size || after.size !== stat.size || after.nlink !== 1 || after.mtimeMs !== stat.mtimeMs) return null;
      const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
      return object(data) ? data : null;
    } finally {
      await file.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}

function summarize(progress: Snapshot) {
  const { pid, status, counts, items } = progress;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 ||
      typeof status !== "string" || !PHASES.has(status) || !object(items)) return null;
  const tally: Record<string, number> = {};
  const rows = Object.entries(items);
  if (!rows.length || rows.length > 413) return null;
  for (const [id, state] of rows) {
    if (!/^\d+$/.test(id) || typeof state !== "string" || !STATES.has(state)) return null;
    tally[state] = (tally[state] ?? 0) + 1;
  }
  if (counts !== undefined) {
    if (!object(counts) || Object.keys(counts).length !== Object.keys(tally).length) return null;
    if (Object.entries(tally).some(([state, n]) => counts[state] !== n)) return null;
  }
  return { pid, status, counts: tally, total: rows.length, items };
}

function observe(health: Snapshot | null | undefined, progress: Snapshot | null | undefined, now: number): Observation {
  const result: Observation = {
    available: health !== undefined || progress !== undefined,
    status: "UNKNOWN", observedAt: 0, counts: {}, alerts: [], total: 0,
  };
  if (!result.available) return result;
  const at = typeof health?.at === "number" ? Math.floor(health.at * 1000) : 0;
  if (Number.isSafeInteger(at) && at > 0 && at <= now + 15_000) result.observedAt = at;
  const batch = progress && summarize(progress);
  if (!batch) {
    result.alerts.push(progress === undefined ? "PROGRESS_MISSING" : "PROGRESS_INVALID");
    return result;
  }
  result.counts = batch.counts;
  result.total = batch.total;
  const { alerts } = result;
  if (batch.counts.PROOF_MISMATCH) alerts.push("PROOF_MISMATCH");

  // These are persisted outcomes, not claims that the watcher or batch is still alive.
  const terminal = batch.status === "FINISHED_WITH_REVIEW" || batch.status === "BLOCKED";
  if (terminal) result.status = batch.status;
  if (batch.status === "BLOCKED") alerts.push("BLOCKED");
  if (!health || !result.observedAt || !Array.isArray(health.alerts)) return result;
  if (now - result.observedAt >= STALE_MS) {
    if (!terminal) result.status = "STALE";
    return result;
  }

  // alerts.jsonl records rising edges only. Even its last event can belong to an old run.
  const current = new Set<unknown>(health.alerts);
  if (current.has("PROGRESS_MISSING") || current.has("PROGRESS_INVALID")) {
    alerts.push(current.has("PROGRESS_MISSING") ? "PROGRESS_MISSING" : "PROGRESS_INVALID");
    return result;
  }
  if (health.pid !== batch.pid) {
    alerts.push("PID_MISMATCH");
    return result;
  }
  if (health.status !== batch.status) {
    // A normal phase change can precede the next poll. Don't replay the prior phase's alerts.
    if (!terminal && health.lock_pid === batch.pid &&
        (health.status === "PREFLIGHT" || health.status === "RECOVERING")) result.status = batch.status;
    return result;
  }

  // Only fixed literals, at most five distinct codes including proof and batch outcome.
  for (const code of ["ITEM_READ_ERROR", "HIGH_REJECTION"]) {
    if (current.has(code)) alerts.push(code);
  }
  if (current.has("LOCK_UNKNOWN")) alerts.push("LOCK_UNKNOWN");
  else if (current.has("PID_MISMATCH") || (health.lock_pid != null && health.lock_pid !== batch.pid)) {
    alerts.push("PID_MISMATCH");
  } else if (batch.status !== "FINISHED_WITH_REVIEW" && (current.has("EXITED") || health.lock_pid === null)) {
    alerts.push("EXITED");
    if (!terminal) result.status = "EXITED";
  } else if (!terminal && health.lock_pid === batch.pid) {
    result.status = batch.status;
    if (current.has("STALLED")) {
      result.status = "STALLED";
      alerts.push("STALLED");
    }
    for (const code of current) {
      const id = typeof code === "string" && /^ITEM_STALLED:(\d+)$/.exec(code)?.[1];
      const state = id && batch.items[id];
      if (state === "VISUAL" || state === "SEALED" || state === "SENDING") {
        alerts.push("ITEM_STALLED");
        break;
      }
    }
  }
  return result;
}

/** Only the server-selected adminCodeHome is trusted. Pin each directory so a rename
 * followed by a symlink swap cannot redirect a subsequent lookup. Linux only. */
export async function observe413(home: string, now = Date.now()): Promise<Observation> {
  const dirs: FileHandle[] = [];
  try {
    if (process.platform !== "linux" || !isAbsolute(home) || home === "/" || resolve(home) !== home) {
      return observe(undefined, undefined, now);
    }
    const flags = READ | constants.O_DIRECTORY;
    let dir = await fs.open(home, flags);
    dirs.push(dir);
    for (const part of ["agentSMark-astra", "media", "prod413"]) {
      dir = await fs.open(`/proc/self/fd/${dir.fd}/${part}`, flags);
      dirs.push(dir);
    }
    const health = await snapshot(dir, "health.json");
    const progress = await snapshot(dir, "progress.json");
    return observe(health, progress, now);
  } catch {
    return observe(undefined, undefined, now);
  } finally {
    await Promise.allSettled(dirs.map(dir => dir.close()));
  }
}
