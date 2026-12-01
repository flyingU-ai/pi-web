/** Lets Steer abort the current tool's own signal without aborting the agent run. */

const interrupts = new Map<string, Set<() => void>>();

function bucket(sessionId: string): Set<() => void> {
  let set = interrupts.get(sessionId);
  if (!set) {
    set = new Set();
    interrupts.set(sessionId, set);
  }
  return set;
}

export function registerSteerInterrupt(sessionId: string, interrupt: () => void): () => void {
  const key = sessionId || "";
  const set = bucket(key);
  set.add(interrupt);
  return () => {
    set.delete(interrupt);
    if (set.size === 0) interrupts.delete(key);
  };
}

/** @deprecated Use registerSteerInterrupt(sessionId, …). */
export function registerBashSteerInterrupt(interrupt: () => void): () => void {
  return registerSteerInterrupt("", interrupt);
}

export function interruptSteer(sessionId: string): void {
  for (const interrupt of [...(interrupts.get(sessionId) ?? [])]) interrupt();
}

/** Abort tools registered without a session id. Used only as a last-resort fallback. */
export function interruptBashForSteer(): void {
  for (const interrupt of [...(interrupts.get("") ?? [])]) interrupt();
}

const STEER_WRAPPED = Symbol.for("pi-web.steerWrapped");

type ExecutableTool = {
  execute?: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    context?: unknown,
  ) => unknown;
};

/** Link Steer abort into each active tool. Idempotent per tool object. */
export function wrapToolsForSteerInPlace(sessionId: string, tools: readonly unknown[]): void {
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    const marked = tool as ExecutableTool & { [STEER_WRAPPED]?: boolean };
    if (typeof marked.execute !== "function" || marked[STEER_WRAPPED]) continue;
    const original = marked.execute.bind(marked);
    marked.execute = async (toolCallId, params, signal, onUpdate, context) => {
      const steerAbort = new AbortController();
      const release = registerSteerInterrupt(sessionId, () => steerAbort.abort());
      try {
        return await original(
          toolCallId,
          params,
          linkAbortSignals([signal, steerAbort.signal]),
          onUpdate,
          context,
        );
      } finally {
        release();
      }
    };
    marked[STEER_WRAPPED] = true;
  }
}

/** Abort when any of the signals abort. A missing signal is ignored. */
export function linkAbortSignals(signals: Array<AbortSignal | undefined>): AbortSignal {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) {
      abort();
      break;
    }
    signal.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}
