import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { resetUltraTask } from "./ultra-guard";
import { buildUltraPrompt, readUltra, readUltraLimits, type UltraLimits } from "./ultra-mode";

export const ULTRA_EXTENSION_NAME = "pi-web-ultra";

export interface UltraExtensionOptions {
  getSessionFile: () => string;
  getSessionId: () => string;
  getParentTokens?: () => number;
  getProviderId?: () => string | undefined;
  readLimits?: () => UltraLimits;
  readState?: (sessionFile: string, sessionId: string) => { on: boolean };
}

/**
 * Append the Ultra orchestration instructions on runs while this session has
 * Ultra enabled. Ultra is a separate mode, so the thinking level is untouched.
 */
export function createUltraExtension(options: UltraExtensionOptions): InlineExtension {
  return {
    name: ULTRA_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("before_agent_start", (event) => {
        const sessionFile = options.getSessionFile();
        const sessionId = options.getSessionId();
        if (!sessionFile) return undefined;
        const state = (options.readState ?? readUltra)(sessionFile, sessionId);
        if (!state.on) return undefined;
        if (event.messageType === "user") {
          let parentTokens = 0;
          try {
            parentTokens = options.getParentTokens?.() ?? 0;
          } catch {
            parentTokens = 0;
          }
          resetUltraTask(sessionId, Number.isFinite(parentTokens) ? parentTokens : 0);
        }
        const limits = options.readLimits?.() ?? readUltraLimits();
        return {
          systemPrompt: `${event.systemPrompt}\n\n${buildUltraPrompt(limits, options.getProviderId?.())}`,
        };
      });
    },
  };
}
