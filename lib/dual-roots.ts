/** DatePool stays the session cwd. Virtual `code/` is that admin's on-disk zone. */

import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  adminCodeHome,
  adminCodeZone,
  allAdminCodeRoots,
  CODE_ZONE_HOME,
  ensureAdminCodeZone,
  extraMountsFor,
  mapExposedCodePath,
} from "./admin-workspaces";
import { currentWebAdmin, sanitizeWebAdmin, warehouseRoot } from "./web-admin-scope";

export const VIRTUAL_CODE_DIR = "code";
export const VIRTUAL_CODE_HOME = CODE_ZONE_HOME;

export type VirtualCodeChild = { name: string; path: string };

export function adminCodeRoot(admin = currentWebAdmin()): string {
  return ensureAdminCodeZone(admin) ? adminCodeHome(admin) : "";
}

export function listVirtualCodeChildren(admin = currentWebAdmin()): VirtualCodeChild[] {
  const name = sanitizeWebAdmin(admin);
  if (!name) return [];
  const zone = ensureAdminCodeZone(name);
  const home = adminCodeHome(name);
  const out: VirtualCodeChild[] = [];
  if (home) out.push({ name: VIRTUAL_CODE_HOME, path: home });
  for (const mount of extraMountsFor(name)) {
    out.push({ name: mount.name, path: mount.path });
  }
  void zone;
  return out;
}

export function canMountVirtualCode(
  warehouse = warehouseRoot(),
  admin = currentWebAdmin(),
): boolean {
  if (!warehouse || !sanitizeWebAdmin(admin)) return false;
  return !existsSync(join(warehouse, VIRTUAL_CODE_DIR));
}

export function isVirtualCodeMount(
  target: string,
  admin = currentWebAdmin(),
): boolean {
  const warehouse = warehouseRoot();
  if (!canMountVirtualCode(warehouse, admin)) return false;
  return resolve(String(target || "")) === resolve(join(warehouse, VIRTUAL_CODE_DIR));
}

export function resolveDualRootPath(
  target: string,
  admin = currentWebAdmin(),
): string {
  const exposed = mapExposedCodePath(target, admin);
  if (exposed) return exposed;
  const warehouse = warehouseRoot();
  if (!canMountVirtualCode(warehouse, admin)) return target;
  const zone = ensureAdminCodeZone(admin);
  if (!zone) return target;
  const prefix = resolve(join(warehouse, VIRTUAL_CODE_DIR));
  const abs = resolve(String(target || ""));
  if (abs === prefix) return zone;
  if (!abs.startsWith(prefix + sep)) return abs;
  return join(zone, abs.slice(prefix.length + 1));
}

/** `git -C` needs a directory. Start at the file so nested repos under `code/` resolve. */
export function gitCwdForPath(target: string, admin = currentWebAdmin()): string {
  let resolved = resolveDualRootPath(target, admin);
  for (;;) {
    try {
      if (statSync(resolved).isDirectory()) return resolved;
    } catch {
      // deleted / untracked — keep walking up
    }
    const parent = dirname(resolved);
    if (parent === resolved) return resolved;
    resolved = parent;
  }
}

export function virtualCodeDisplayPath(realPath: string, admin = currentWebAdmin()): string {
  const warehouse = warehouseRoot();
  if (!warehouse) return realPath;
  const abs = resolve(realPath);
  const zone = adminCodeZone(admin);
  if (zone) {
    const root = resolve(zone);
    if (abs === root) return join(warehouse, VIRTUAL_CODE_DIR);
    if (abs.startsWith(root + sep)) {
      return join(warehouse, VIRTUAL_CODE_DIR, abs.slice(root.length + 1));
    }
  }
  for (const child of listVirtualCodeChildren(admin)) {
    const root = resolve(child.path);
    if (abs === root) return join(warehouse, VIRTUAL_CODE_DIR, child.name);
    if (abs.startsWith(root + sep)) {
      return join(warehouse, VIRTUAL_CODE_DIR, child.name, abs.slice(root.length + 1));
    }
  }
  return realPath;
}

function safeAdminDir(admin: string): string {
  return String(admin || "").replace(/[^A-Za-z0-9._-]/g, "_");
}

export function termWorkspacesRoot(env: NodeJS.ProcessEnv = process.env): string {
  // Prefer a host-local disk. DatePool NFS is only the fallback when lab
  // did not export PI_WEB_TERM_WS_ROOT (default /home/aoi/session-private/term-ws).
  if (env.PI_WEB_TERM_WS_ROOT) return env.PI_WEB_TERM_WS_ROOT;
  const warehouse = String(env.ANNOTATION_WORKSPACE_ROOT || env.PI_WEB_OPEN_FOLDER || "").trim()
    || warehouseRoot();
  if (warehouse) return join(warehouse, ".agent", "term-ws");
  return join(homedir(), ".pi", "agent", "term-ws");
}

export function terminalWorkspaceRoot(
  admin = currentWebAdmin(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const name = safeAdminDir(admin);
  if (!name) return "";
  return join(termWorkspacesRoot(env), name);
}

export function isForeignTermWorkspace(
  cwd: string,
  admin = currentWebAdmin(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const base = termWorkspacesRoot(env);
  const mine = terminalWorkspaceRoot(admin, env);
  if (!base || !mine) return false;
  const abs = resolve(cwd);
  const root = resolve(base);
  if (abs !== root && !abs.startsWith(root + sep)) return false;
  const own = resolve(mine);
  return abs !== own && !abs.startsWith(own + sep);
}

function ensureSymlink(link: string, target: string): void {
  try {
    const current = lstatSync(link);
    if (current.isSymbolicLink() && readlinkSync(link) === target) return;
    rmSync(link, { recursive: true, force: true });
  } catch {
    // missing
  }
  symlinkSync(target, link);
}

export function ensureTerminalWorkspace(admin = currentWebAdmin()): string {
  const warehouse = warehouseRoot();
  const zone = ensureAdminCodeZone(admin);
  const ws = terminalWorkspaceRoot(admin);
  if (!ws || !warehouse || !zone) return "";
  mkdirSync(ws, { recursive: true });
  ensureSymlink(join(ws, "data"), resolve(warehouse));
  ensureSymlink(join(ws, VIRTUAL_CODE_DIR), resolve(zone));
  return ws;
}

export function resolveTerminalCwd(requestedCwd: string, admin = currentWebAdmin()): string {
  const warehouse = warehouseRoot();
  if (isForeignTermWorkspace(requestedCwd, admin)) return "";
  if (!warehouse || !canMountVirtualCode(warehouse, admin)) return requestedCwd;
  if (resolve(requestedCwd) !== resolve(warehouse)) return requestedCwd;
  return ensureTerminalWorkspace(admin) || requestedCwd;
}

/** DatePool bash starts in term-ws so relative `code/` follows the admin zone. */
export function resolveAgentBashCwd(requestedCwd: string, admin = currentWebAdmin()): string {
  return resolveTerminalCwd(requestedCwd, admin) || requestedCwd;
}

function replaceBounded(text: string, prefix: string, replacement: string, allowSlash: boolean): string {
  if (!prefix) return text;
  let out = "";
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(prefix, from);
    if (at < 0) {
      out += text.slice(from);
      break;
    }
    const prev = at > 0 ? text[at - 1] : "";
    const boundary = at === 0 || /[\s"'`;|&<>()=]/.test(prev);
    const next = text[at + prefix.length];
    const ended = next === undefined || /[\s"'`;|&<>()]/.test(next);
    const slash = next === "/";
    if (boundary && (ended || (allowSlash && slash))) {
      out += text.slice(from, at) + replacement;
      from = at + prefix.length;
      continue;
    }
    out += text.slice(from, at + 1);
    from = at + 1;
  }
  return out;
}

/** Own leaf, virtual home, and this login's extra mounts. Another login stays put. */
function rewriteCodeRoot(
  text: string,
  prefix: string,
  admin: string,
  zone: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  let out = replaceBounded(text, `${prefix}/${admin}`, zone, true);
  out = replaceBounded(out, `${prefix}/${CODE_ZONE_HOME}`, `${zone}/${CODE_ZONE_HOME}`, true);
  for (const mount of extraMountsFor(admin, env)) {
    out = replaceBounded(out, `${prefix}/${mount.name}`, `${zone}/${mount.name}`, true);
  }
  return replaceBounded(out, prefix, zone, false);
}

/** Map virtual `$池/code/...` and the exposed `$池/.agent/code` root onto this login. */
export function rewriteVirtualCodeText(
  text: string,
  admin = currentWebAdmin(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!text) return text;
  const warehouseRaw = String(env.ANNOTATION_WORKSPACE_ROOT || env.PI_WEB_OPEN_FOLDER || "").trim();
  const warehouse = warehouseRaw ? resolve(warehouseRaw) : warehouseRoot();
  const name = sanitizeWebAdmin(admin);
  const zone = adminCodeZone(name || admin, env);
  if (!warehouse || !name || !zone) return text;
  const resolvedZone = resolve(zone);
  let out = rewriteCodeRoot(text, resolve(join(warehouse, ".agent", "code")), name, resolvedZone, env);
  out = rewriteCodeRoot(out, "data/.agent/code", name, resolvedZone, env);
  out = rewriteCodeRoot(out, ".agent/code", name, resolvedZone, env);
  if (!canMountVirtualCode(warehouse, name)) return out;
  const prefix = resolve(join(warehouse, VIRTUAL_CODE_DIR));
  out = replaceBounded(out, `${prefix}/${name}`, resolvedZone, true);
  return out.split(prefix).join(resolvedZone);
}

export function adminWritableRoots(admin = currentWebAdmin()): string[] {
  return allAdminCodeRoots(admin);
}

export { adminCodeHome, adminCodeZone };
