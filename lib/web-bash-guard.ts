/** Fleet numbers and DatePool path classifiers. No bash/find deny hooks. */

import { catalogDataPoolRoots, isCatalogDataPoolRoot } from "./data-pools";

export const FLEET_SLOT_CTX = 131072;
export const FLEET_MAX_TOKENS = 16384;

/** Model-asked wall timeout. Missing/invalid → no wall, same as local pi-vllm. */
export function resolveBashTimeout(timeout: unknown): number | undefined {
  const n = Number(timeout);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

function poolRootFromEnv(): string {
  return String(
    process.env.ANNOTATION_WORKSPACE_ROOT || process.env.PI_WEB_OPEN_FOLDER || "",
  ).replace(/\/+$/, "");
}

export function isDatePoolRoot(absPath: string): boolean {
  const p = String(absPath || "").replace(/\/+$/, "");
  if (!p) return false;
  if (isCatalogDataPoolRoot(p)) return true;
  const envRoot = poolRootFromEnv();
  if (envRoot && p === envRoot) return true;
  if (/AgentSMarkDatePoolv2$/i.test(p)) return true;
  const base = p.split("/").pop() || "";
  if (/^DatePool$/i.test(base)) return true;
  return false;
}

export function isUnderPool(absPath: string): boolean {
  const p = String(absPath || "").replace(/\/+$/, "");
  for (const root of catalogDataPoolRoots()) {
    if (p === root || p.startsWith(`${root}/`)) return true;
  }
  const root = poolRootFromEnv();
  if (root && (p === root || p.startsWith(`${root}/`))) return true;
  if (isDatePoolRoot(p)) return true;
  return /AgentSMarkDatePoolv2(?:\/|$)/i.test(p) || /\/DatePool(?:\/|$)/i.test(p);
}

/** Image seas only: one page, never dump 5万切图. Warehouse names at DatePool root are not heavy. */
export const HEAVY_DIR_LIST_PAGE = 80;
/** Safety cap if a DatePool ever grows into thousands of names. Prefer workspace.yaml then. */
export const POOL_ROOT_LIST_CAP = 10_000;

export function isPoolHeavyDir(absPath: string): boolean {
  const p = String(absPath || "").replace(/\/+$/, "");
  if (!p) return false;
  const base = p.split("/").pop() || "";
  if (base === "_crops" || base === "jpegimages" || base === "JPEGImages") return true;
  if (base === "cache") {
    const parent = p.slice(0, Math.max(0, p.length - "/cache".length));
    if (isDatePoolRoot(parent) || isUnderPool(parent)) return true;
  }
  return false;
}

export function selectListedDirents<T extends { name: string }>(
  dirents: T[],
  opts: { heavy?: boolean; poolRoot?: boolean; preferNames?: Iterable<string> } = {},
): { dirents: T[]; truncated: boolean } {
  if (opts.heavy && dirents.length > HEAVY_DIR_LIST_PAGE) {
    const keep = dirents.filter((d) => d.name.startsWith("pool_distribution"));
    const rest = dirents.filter((d) => !d.name.startsWith("pool_distribution")).slice(0, HEAVY_DIR_LIST_PAGE);
    return { dirents: [...keep, ...rest], truncated: true };
  }
  if (opts.poolRoot && dirents.length > POOL_ROOT_LIST_CAP) {
    const prefer = new Set(opts.preferNames || []);
    const rank = (name: string) => (name.startsWith("pool_distribution") || prefer.has(name) ? 0 : 1);
    const ordered = [...dirents].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
    return { dirents: ordered.slice(0, POOL_ROOT_LIST_CAP), truncated: true };
  }
  return { dirents, truncated: false };
}

/** Streaming find/fd/rglob is not progress for an optional idle fuse. Not a deny. */
export function isWalkLikeCommand(command: string): boolean {
  const cmd = String(command || "").replace(/\s+/g, " ").trim();
  return /\bfind\b/.test(cmd)
    || /\bfd\b/.test(cmd)
    || /\brglob\s*\(/.test(cmd)
    || /\bos\.walk\s*\(/.test(cmd)
    || /\bPath\.glob\s*\(/.test(cmd)
    || /(?:^|[;&|]\s*)du\b/.test(cmd);
}
