import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Ultra strategy state. Ultra is orthogonal to the thinking level: the user
 * keeps whatever reasoning level they selected and turns on proactive
 * multi-agent delegation for the session.
 */
export const ULTRA_DEFAULTS = {
  maxConcurrent: 3,
  localMaxConcurrent: 1,
  maxSubagents: 6,
  maxDepth: 1,
  tokenBudget: 2_000_000,
  subagentMaxTurns: 20,
} as const;

export interface UltraLimits {
  maxConcurrent: number;
  localMaxConcurrent: number;
  maxSubagents: number;
  maxDepth: number;
  tokenBudget: number;
  subagentMaxTurns: number;
}

function envInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

export function readUltraLimits(env: NodeJS.ProcessEnv = process.env): UltraLimits {
  return {
    maxConcurrent: envInt(
      env,
      "PI_WEB_ULTRA_MAX_CONCURRENT",
      ULTRA_DEFAULTS.maxConcurrent,
      1,
      32,
    ),
    localMaxConcurrent: envInt(
      env,
      "PI_WEB_ULTRA_LOCAL_MAX_CONCURRENT",
      ULTRA_DEFAULTS.localMaxConcurrent,
      1,
      32,
    ),
    maxSubagents: envInt(
      env,
      "PI_WEB_ULTRA_MAX_SUBAGENTS",
      ULTRA_DEFAULTS.maxSubagents,
      1,
      64,
    ),
    maxDepth: envInt(
      env,
      "PI_WEB_ULTRA_MAX_DEPTH",
      ULTRA_DEFAULTS.maxDepth,
      1,
      1,
    ),
    tokenBudget: envInt(
      env,
      "PI_WEB_ULTRA_TOKEN_BUDGET",
      ULTRA_DEFAULTS.tokenBudget,
      1_000,
      1_000_000_000,
    ),
    subagentMaxTurns: envInt(
      env,
      "PI_WEB_ULTRA_SUBAGENT_MAX_TURNS",
      ULTRA_DEFAULTS.subagentMaxTurns,
      1,
      1_000,
    ),
  };
}

export function isLocalProvider(providerId?: string | null): boolean {
  const id = (providerId ?? "").toLowerCase();
  return id === "llamacpp" || id.startsWith("llamacpp-") || id.startsWith("local");
}

/** Local shared endpoints queue concurrent requests, so they get a lower default. */
export function ultraConcurrencyForProvider(
  limits: UltraLimits,
  providerId?: string | null,
): number {
  return isLocalProvider(providerId) ? limits.localMaxConcurrent : limits.maxConcurrent;
}

export function ultraPathForSession(sessionFile: string): string {
  return `${sessionFile}.ultra.json`;
}

export interface UltraState {
  version: 1;
  sessionId: string;
  on: boolean;
}

export function emptyUltra(sessionId: string): UltraState {
  return { version: 1, sessionId, on: false };
}

export function normalizeUltra(value: unknown, sessionId: string): UltraState {
  if (!value || typeof value !== "object") return emptyUltra(sessionId);
  const row = value as Partial<UltraState>;
  return {
    version: 1,
    sessionId: typeof row.sessionId === "string" && row.sessionId ? row.sessionId : sessionId,
    on: row.on === true,
  };
}

export function readUltra(sessionFile: string, sessionId = ""): UltraState {
  try {
    return normalizeUltra(
      JSON.parse(readFileSync(ultraPathForSession(sessionFile), "utf8")),
      sessionId,
    );
  } catch {
    return emptyUltra(sessionId);
  }
}

export function writeUltra(sessionFile: string, state: UltraState): void {
  const path = ultraPathForSession(sessionFile);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

export function setUltraOn(sessionFile: string, sessionId: string, on: boolean): UltraState {
  const state: UltraState = { version: 1, sessionId, on };
  writeUltra(sessionFile, state);
  return state;
}

export function readUltraOn(sessionFile: string, sessionId = ""): boolean {
  return readUltra(sessionFile, sessionId).on;
}

export function buildUltraPrompt(
  limits: UltraLimits,
  providerId?: string | null,
): string {
  const concurrency = ultraConcurrencyForProvider(limits, providerId);
  const budget = limits.tokenBudget.toLocaleString("en-US");
  return `## Ultra multi-agent mode (enabled)

Ultra mode is ON. Your selected thinking level is unchanged; you can also proactively delegate work to parallel subagents through the \`Agent\` tool.

- First decide whether the task has at least two independent, parallelizable workstreams (for example separate modules, independent investigations, or disjoint files/tests). If it does not — a single-file edit, simple question, or strictly sequential fix — do the work yourself and do not spawn subagents.
- When delegating, give each subagent a concise brief: goal, exact scope/files, constraints (read-only by default; do not touch files outside its assigned scope), expected output/evidence, and a stop condition.
- Launch independent subagents in parallel (prefer \`run_in_background: true\` for independent investigations; you will be notified when they complete). Multiple \`Agent\` calls in the same response run in parallel. Do not duplicate work already delegated.
- Avoid parallel writes to the same file or module. Use \`isolation: "worktree"\` or assign disjoint files; default to read-only research when unsure.
- Platform limits for this task: at most ${limits.maxSubagents} subagents, max depth ${limits.maxDepth} (subagents cannot create nested subagents), concurrency ${concurrency} for this provider (${limits.localMaxConcurrent} on local shared endpoints), and a token budget of ${budget} total across the parent and its subagents. Requests beyond these limits are rejected by the platform.
- Use \`get_subagent_result\` to collect results, \`steer_subagent\` to correct a running subagent, and stop subagents that are no longer needed. Do not finish with raw stitched outputs: verify, reconcile contradictions, and synthesize the final answer yourself.`;
}
