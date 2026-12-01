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
  const value = raw?.trim().toLowerCase();
  if (!value || !LEVELS.has(value as ThinkingLevel)) return undefined;
  return value as ThinkingLevel;
}
