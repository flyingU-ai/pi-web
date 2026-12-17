import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

const LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Web-process thinking default. Lab sets PI_THINKING_LEVEL=low so the UI and
 * new sessions do not inherit the CLI settings.json value (often `high`).
 * Unset / invalid → undefined, and callers fall back to settings. Does not
 * rewrite models.json or cloud provider catalogs.
 */
export function envThinkingLevel(
  raw: string | undefined = process.env.PI_THINKING_LEVEL,
): ThinkingLevel | undefined {
  return concreteThinkingLevel(raw);
}

export function concreteThinkingLevel(raw: string | undefined): ThinkingLevel | undefined {
  const value = raw?.trim().toLowerCase();
  if (!value || !LEVELS.has(value as ThinkingLevel)) return undefined;
  return value as ThinkingLevel;
}

/**
 * New-session thinking. A per-model setting (1214 → max) beats the lab env
 * (`PI_THINKING_LEVEL=low`). The env still beats an enabledModels pin, which
 * is what Qwen sessions already do.
 */
export function startupThinkingLevel(
  explicit: ThinkingLevel | undefined,
  perModel: string | undefined,
  envLevel: ThinkingLevel | undefined,
  scopedPin: ThinkingLevel | undefined,
): ThinkingLevel | undefined {
  if (explicit) return explicit;
  const pinned = concreteThinkingLevel(perModel);
  if (pinned) return pinned;
  return envLevel ?? scopedPin;
}

/**
 * Model switch. Apply that model's saved level. Leaving a model that had one
 * restores the lab env, so Qwen does not stay on the level 1214 just used.
 * Other switches keep the current level.
 */
export function thinkingLevelAfterModelChange(
  nextPerModel: string | undefined,
  previousPerModel: string | undefined,
  envLevel: ThinkingLevel | undefined,
): ThinkingLevel | undefined {
  const next = concreteThinkingLevel(nextPerModel);
  if (next) return next;
  if (concreteThinkingLevel(previousPerModel)) return envLevel;
  return undefined;
}
