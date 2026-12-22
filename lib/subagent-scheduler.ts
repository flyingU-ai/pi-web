import { isLocalProvider, readUltraLimits } from "./ultra-mode";

export function subagentTarget(model?: { provider?: string; baseUrl?: string }, limits = readUltraLimits()) {
  const provider = model?.provider?.trim().toLowerCase();
  let key = `provider:${provider || "unknown"}`;
  let local = isLocalProvider(provider);
  if (model?.baseUrl) {
    try {
      const url = new URL(model.baseUrl);
      // Share capacity across aliases without retaining credentials or query strings.
      if (url.origin !== "null") key = url.origin + url.pathname.replace(/\/+$/, "");
      local ||= /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/.test(url.hostname);
    } catch { /* Non-URL transports use the provider key. */ }
  }
  return { key, limit: local ? limits.localMaxConcurrent : limits.maxConcurrent };
}

export function isRateLimited(error: unknown): boolean {
  const e = error as { status?: number; statusCode?: number; message?: string; code?: string } | undefined;
  return e?.status === 429 || e?.statusCode === 429 ||
    /\b429\b|rate[ _-]?limit|too many requests/i.test(typeof error === "string" ? error : `${e?.message} ${e?.code}`);
}
