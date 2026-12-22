/**
 * Cross-login path gate for bash / read / write / edit.
 * The session login decides. This is not a timeout wall and is not a system prompt.
 */

import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { isAbsolute, join, resolve, sep } from "node:path";
import { isBlockedAdminLeaf } from "./admin-leaf";
import {
  adminCodeZone,
  codeZonesRoot,
  extraMountsFor,
  isForeignAdminCodePath,
  legacyCodeHomesRoot,
  loadAdminExtraMounts,
  mapExposedCodePath,
} from "./admin-workspaces";
import { isSuperadmin } from "./admin-usage";
import { extraDataPoolRoots, isReadonlyDataPoolPath, READONLY_DATA_POOL_REASON } from "./data-pools";
import { isForeignTermWorkspace, rewriteVirtualCodeText, termWorkspacesRoot } from "./dual-roots";
import { sanitizeWebAdmin, warehouseRoot } from "./web-admin-scope";

const HYF_ROOT = "/home/aoi/hyf";
/** Production trees a superadmin may write, including the lab pi-web symlink. */
const SUPERADMIN_PROD_ROOTS = [
  "/home/aoi/hyf/prod/pi-web",
  "/home/aoi/hyf/prod/agentSMark-web/vendor/pi-web",
  "/home/aoi/hyf/prod/agentSMark",
  "/home/aoi/hyf/prod/agentSMark-web",
] as const;
const FOREIGN = "路径属于其他登录名的代码区，这次不能读也不能写。";
const HYF_WRITE = "这个 /home/aoi/hyf 目录没有登记给当前登录名，不能写入。私有文件放 code/home。";
const PRIVATE = "这个路径属于会话或密钥目录，只能访问当前登录名自己的那一份。";

export type AdminPathAction = "read" | "write";

function warehouseOf(env: NodeJS.ProcessEnv): string {
  const data = String(env.ANNOTATION_WORKSPACE_ROOT || env.PI_WEB_OPEN_FOLDER || "").trim();
  if (data) return resolve(data);
  return warehouseRoot();
}

const CODE_ALIASES = ["data/.agent/code", ".agent/code", "code"] as const;

/** Relative `code/…`, `.agent/code/…`, and `data/.agent/code/…` become `$池` paths. */
export function absolutizeCodeAlias(
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!raw || isAbsolute(raw)) return raw;
  const warehouse = warehouseOf(env);
  if (!warehouse) return raw;
  const norm = raw.replace(/^\.\//, "");
  for (const alias of CODE_ALIASES) {
    if (norm === alias || norm.startsWith(`${alias}/`)) {
      const tail = norm.startsWith("data/") ? norm.slice("data/".length) : norm;
      return join(warehouse, tail);
    }
  }
  return raw;
}

/** Map `$池/code/...` and `$池/.agent/code/...` onto this login's zone. No mkdir. */
export function lexicalAdminCodePath(
  target: string,
  admin: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const abs = resolve(target);
  const exposed = mapExposedCodePath(abs, admin, env);
  if (exposed) return exposed;
  const warehouse = warehouseOf(env);
  if (!warehouse) return abs;
  const prefix = resolve(join(warehouse, "code"));
  const zone = adminCodeZone(admin, env);
  if (!zone) return abs;
  if (abs === prefix) return zone;
  if (abs.startsWith(prefix + sep)) return join(zone, abs.slice(prefix.length + 1));
  return abs;
}

function underTree(target: string, root: string): boolean {
  if (!root) return false;
  const abs = resolve(target);
  const base = resolve(root);
  return abs === base || abs.startsWith(base + sep);
}

function superadminProdWrite(target: string, admin: string): boolean {
  if (!isSuperadmin(admin)) return false;
  return SUPERADMIN_PROD_ROOTS.some((root) => underTree(target, root));
}

function unregisteredHyfWrite(target: string, admin: string, env: NodeJS.ProcessEnv): boolean {
  if (!underTree(target, HYF_ROOT)) return false;
  const name = sanitizeWebAdmin(admin);
  if (!name) return true;
  if (superadminProdWrite(target, name)) return false;
  return !extraMountsFor(name, env).some((mount) => underTree(target, mount.path));
}

function sessionsRoot(env: NodeJS.ProcessEnv): string {
  const explicit = String(env.PI_WEB_SESSIONS_ROOT || "").trim();
  if (explicit) return resolve(explicit);
  const warehouse = warehouseOf(env);
  return warehouse ? resolve(warehouse, ".agent", "sessions") : "/home/aoi/session-private";
}

function baseName(target: string): string {
  const slash = target.lastIndexOf("/");
  return slash >= 0 ? target.slice(slash + 1) : target;
}

/** Session files stay in the current leaf. Machine secrets are not readable. */
function privatePathBlock(target: string, admin: string, env: NodeJS.ProcessEnv): string | null {
  const abs = resolve(target);
  const base = baseName(abs);
  if (base === "provider-runtime-secrets.json" || base === ".ticket-secret") return PRIVATE;
  const root = sessionsRoot(env);
  if (!root || !underTree(abs, root)) return null;
  // Code zones and bash cwd sit next to jsonl leaves under the same host root.
  // Cross-login cuts belong to isForeignAdminCodePath / isForeignTermWorkspace.
  const zones = codeZonesRoot(env);
  if (zones && underTree(abs, zones)) return null;
  const term = termWorkspacesRoot(env);
  if (term && underTree(abs, term)) return null;
  if (!admin || isBlockedAdminLeaf(admin)) return PRIVATE;
  const mine = resolve(join(root, admin));
  if (underTree(abs, mine)) return null;
  return PRIVATE;
}

export function adminPathBlockReason(
  target: string,
  admin: string,
  action: AdminPathAction,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = String(target || "").trim();
  if (!raw) return null;
  const name = sanitizeWebAdmin(admin);
  const abs = isAbsolute(raw) ? lexicalAdminCodePath(raw, name, env) : raw;
  if (isAbsolute(raw)) {
    const blocked = privatePathBlock(abs, name, env);
    if (blocked) return blocked;
    if (isForeignAdminCodePath(abs, name, env) || isForeignTermWorkspace(abs, name, env)) return FOREIGN;
    if (action === "write" && isReadonlyDataPoolPath(abs, env)) return READONLY_DATA_POOL_REASON;
    if (action === "write" && unregisteredHyfWrite(abs, name, env)) return HYF_WRITE;
  }
  return null;
}

function scanPrefix(text: string, prefix: string): string[] {
  const found: string[] = [];
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(prefix, from);
    if (at < 0) break;
    let end = at + prefix.length;
    while (end < text.length && !/[\s"'`;|&<>()]/.test(text[end])) end += 1;
    const raw = text.slice(at, end).replace(/[.,:]+$/, "");
    if (raw.length > prefix.length || raw === prefix) found.push(raw);
    from = Math.max(end, at + prefix.length);
  }
  return found;
}

export function sensitiveCommandPaths(command: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const prefixes = [HYF_ROOT, sessionsRoot(env), codeZonesRoot(env), legacyCodeHomesRoot(env)];
  const warehouse = warehouseOf(env);
  if (warehouse) {
    prefixes.push(join(warehouse, "code"));
    prefixes.push(join(warehouse, ".agent", "code"));
  }
  prefixes.push("data/.agent/code", ".agent/code");
  for (const poolRoot of extraDataPoolRoots(env)) prefixes.push(poolRoot);
  for (const mounts of Object.values(loadAdminExtraMounts(env))) {
    for (const mount of mounts) prefixes.push(mount.path);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const prefix of prefixes) {
    if (!prefix) continue;
    for (const path of scanPrefix(command, prefix)) {
      if (seen.has(path)) continue;
      seen.add(path);
      out.push(path);
    }
  }
  return out;
}

function lastToken(command: string): string {
  const tokens = command.split(/\s+/).filter(Boolean);
  return (tokens[tokens.length - 1] || "").replace(/^['"]|['"]$/g, "");
}

function isWriteDestination(command: string, raw: string): boolean {
  const idx = command.indexOf(raw);
  if (idx < 0) return false;
  const before = command.slice(Math.max(0, idx - 120), idx);
  if (/(?:>>?)\s*['"]?$/.test(before)) return true;
  if (/\b(?:mkdir|rm|touch|tee|install|chmod|chown|truncate)\b[^&|;]*$/.test(before)) return true;
  if (/open\s*\(\s*['"]$/.test(before)) {
    const after = command.slice(idx + raw.length, idx + raw.length + 16);
    if (/['"]\s*,\s*['"][wa+]/.test(after)) return true;
  }
  if (/\b(?:cp|mv|rsync)\b/.test(command)) {
    const dest = lastToken(command);
    return dest === raw || dest.startsWith(`${raw}/`);
  }
  return false;
}

const GIT_READONLY_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "ls-remote",
  "cat-file", "describe", "blame", "annotate", "shortlog", "grep", "reflog", "show-ref",
  "for-each-ref", "name-rev", "merge-base", "rev-list", "count-objects", "fsck", "version",
  "help", "check-ignore", "check-attr", "var", "whatchanged", "range-diff", "diff-tree",
  "diff-index", "diff-files", "archive",
]);

function gitSubcommandIsWrite(sub: string, args: string[]): boolean {
  if (GIT_READONLY_SUBCOMMANDS.has(sub)) return false;
  const positional = args.filter((arg) => !arg.startsWith("-"));
  if (sub === "hash-object") return args.includes("-w") || args.includes("--write");
  if (sub === "branch") {
    return args.some((arg) => /^(?:-[dDmMcCf]|--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description))/.test(arg))
      || positional.length > 0;
  }
  if (sub === "tag") {
    if (args.some((arg) => /^(?:-[adsfmuF]|--(?:delete|annotate|sign|force|message|file))/i.test(arg))) return true;
    return positional.length > 0 && !args.some((arg) => /^(?:-l|--list|--verify)/.test(arg));
  }
  if (sub === "remote") {
    return positional.some((arg) => ["add", "remove", "rm", "rename", "set-url", "set-head", "prune", "update", "set-branches"].includes(arg));
  }
  if (sub === "stash") return !(positional.length === 0 || positional[0] === "list" || positional[0] === "show");
  if (sub === "worktree") return !(positional.length === 0 || positional[0] === "list");
  if (sub === "config") {
    const read = args.some((arg) => /^(?:--get|--get-all|--get-regexp|--list|--show-origin|--show-scope|--name-only|--get-urlmatch|-l)$/.test(arg));
    return !read && positional.length > 0;
  }
  if (sub === "notes" || sub === "submodule") {
    return !(positional.length === 0 || ["list", "show", "status", "summary"].includes(positional[0]));
  }
  return true;
}

/** Split a shell command into simple commands and report git write invocations. */
export function commandHasGitWrite(command: string): boolean {
  for (const part of command.split(/\s*(?:&&|\|\||[;|\n&])\s*/)) {
    const tokens = part.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    const gitAt = tokens.findIndex((token) => /(?:^|\/)git$/.test(token.replace(/^['"]|['"]$/g, "")));
    if (gitAt < 0) continue;
    const args: string[] = [];
    let sub: string | null = null;
    for (let i = gitAt + 1; i < tokens.length; i++) {
      const token = tokens[i].replace(/^['"]|['"]$/g, "");
      if (sub === null) {
        if (token === "-C" || token === "-c" || token === "--git-dir" || token === "--work-tree"
          || token === "--namespace" || token === "--config-env" || token === "--exec-path" || token === "--super-prefix") {
          i += 1;
          continue;
        }
        if (token.startsWith("-")) continue;
        sub = token;
        continue;
      }
      args.push(token);
    }
    if (sub && gitSubcommandIsWrite(sub, args)) return true;
  }
  return false;
}

export function bashCommandBlockReason(
  command: string,
  admin: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const name = sanitizeWebAdmin(admin);
  const rewritten = rewriteVirtualCodeText(command, name, env);
  if (rewritten.includes("provider-runtime-secrets.json")) return PRIVATE;
  const gitWrite = commandHasGitWrite(rewritten);
  for (const raw of sensitiveCommandPaths(rewritten, env)) {
    const abs = lexicalAdminCodePath(absolutizeCodeAlias(raw, env), name, env);
    const blocked = privatePathBlock(resolve(raw), name, env) || privatePathBlock(abs, name, env);
    if (blocked) return blocked;
    if (isForeignAdminCodePath(abs, name, env) || isForeignTermWorkspace(abs, name, env)) return FOREIGN;
    if ((gitWrite || isWriteDestination(rewritten, raw)) && isReadonlyDataPoolPath(resolve(raw), env)) return READONLY_DATA_POOL_REASON;
    if ((gitWrite || isWriteDestination(rewritten, raw)) && unregisteredHyfWrite(resolve(raw), name, env)) return HYF_WRITE;
  }
  return null;
}

type ToolInput = { command?: string; path?: string; file_path?: string };

export function gateToolInput(
  toolName: string,
  input: ToolInput,
  admin: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const name = sanitizeWebAdmin(admin);
  if (toolName === "bash" || toolName === "powershell") {
    const command = rewriteVirtualCodeText(String(input.command || ""), name, env);
    input.command = command;
    return bashCommandBlockReason(command, name, env);
  }
  const write = toolName === "write" || toolName === "edit";
  if (!write && toolName !== "read" && toolName !== "ls" && toolName !== "grep" && toolName !== "find") {
    return null;
  }
  const hadFile = typeof input.file_path === "string";
  const raw = String(input.path || input.file_path || "");
  const absolute = absolutizeCodeAlias(raw, env);
  const mapped = absolute && (isAbsolute(absolute) || absolute !== raw)
    ? lexicalAdminCodePath(absolute, name, env)
    : raw;
  if (mapped && mapped !== raw) {
    input.path = mapped;
    if (hadFile) input.file_path = mapped;
  }
  return adminPathBlockReason(input.path || raw, name, write ? "write" : "read", env);
}

export const ADMIN_PATH_GATE_EXTENSION = "pi-web-admin-path-gate";

export function createAdminPathGateExtension(options: { admin?: string } = {}): InlineExtension {
  return {
    name: ADMIN_PATH_GATE_EXTENSION,
    hidden: true,
    factory: (pi) => {
      pi.on("tool_call", (event) => {
        const admin = sanitizeWebAdmin(options.admin || "") || undefined;
        const input = event.input as ToolInput;
        const reason = gateToolInput(event.toolName, input, admin || "", process.env);
        if (!reason) return undefined;
        return { block: true, reason };
      });
    },
  };
}
