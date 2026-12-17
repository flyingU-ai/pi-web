import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { emptyExtra, locateManifest, platformFromRecord, type ExtraState, type PlatformFields } from "./extra-loop";

export type PlatformCreds = PlatformFields;

const TAIL_BYTES = 512 * 1024;

export function extraPathForSession(sessionFile: string): string {
  return `${sessionFile}.extra.json`;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function normalizeExtra(value: unknown, sessionId: string): ExtraState {
  const blank = emptyExtra(sessionId);
  if (!value || typeof value !== "object") return blank;
  const row = value as Partial<ExtraState>;
  const phase = row.phase;
  return {
    on: row.on === true,
    sessionId: typeof row.sessionId === "string" && row.sessionId ? row.sessionId : sessionId,
    goal: typeof row.goal === "string" ? row.goal : "",
    watching: asStringList(row.watching),
    sent: asStringList(row.sent),
    inflight: asStringList(row.inflight),
    phase: phase === "idle" || phase === "watching" || phase === "query-error" || phase === "sent" || phase === "off" || phase === "missing-credentials"
      ? phase
      : (row.on === true ? "idle" : "off"),
    note: typeof row.note === "string" ? row.note : "",
    manifestPath: typeof row.manifestPath === "string" ? row.manifestPath : "",
    projectName: typeof row.projectName === "string" ? row.projectName : "",
    rounds: Array.isArray(row.rounds)
      ? row.rounds.flatMap((round) => {
        if (!round || typeof round !== "object") return [];
        const item = round as { taskIds?: unknown; sentAt?: unknown; ended?: unknown };
        return [{
          taskIds: asStringList(item.taskIds),
          sentAt: typeof item.sentAt === "string" ? item.sentAt : "",
          ended: typeof item.ended === "string" ? item.ended : "",
        }];
      }).slice(-30)
      : [],
  };
}

export function readExtra(sessionFile: string, sessionId: string): ExtraState {
  try {
    return normalizeExtra(JSON.parse(readFileSync(extraPathForSession(sessionFile), "utf8")), sessionId);
  } catch {
    return emptyExtra(sessionId);
  }
}

export function writeExtra(sessionFile: string, state: ExtraState): void {
  const path = extraPathForSession(sessionFile);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

export function readPlatform(manifestPath: string): PlatformCreds | null {
  if (!manifestPath || manifestPath.includes("..")) return null;
  try {
    return platformFromRecord(JSON.parse(readFileSync(manifestPath, "utf8")), basename(dirname(manifestPath)));
  } catch {
    return null;
  }
}

export function manifestFromText(text: string, remembered = ""): string {
  const located = locateManifest(text, (path) => {
    try {
      return existsSync(path);
    } catch {
      return false;
    }
  });
  if (located) return located;
  if (remembered && readPlatform(remembered)) return remembered;
  return "";
}

export function readSessionTail(sessionFile: string): string {
  let fd: number | null = null;
  try {
    fd = openSync(sessionFile, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const read = readSync(fd, buffer, 0, buffer.length, start);
    let text = buffer.subarray(0, read).toString("utf8");
    if (start > 0) {
      const newline = text.indexOf("\n");
      text = newline === -1 ? "" : text.slice(newline + 1);
    }
    return text;
  } catch {
    return "";
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
