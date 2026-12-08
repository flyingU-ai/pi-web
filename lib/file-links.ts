interface LocalFileClickEvent {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function shouldOpenLocalFileInApp(event: LocalFileClickEvent): boolean {
  // Browsers block file:// navigation from Pi Web's HTTP origin, so the
  // platform primary modifier must use the same in-app preview as a plain click.
  return !event.defaultPrevented
    && event.button === 0
    && !event.shiftKey
    && !event.altKey;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeFilePathSlashes(filePath: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith("\\\\")) {
    return filePath.replace(/\\/g, "/");
  }
  return filePath;
}

function stripLineSuffix(filePath: string): string {
  return filePath.replace(/:\d+(?::\d+)?$/, "");
}

function normalizeLocalPath(filePath: string): string {
  const normalized = normalizeFilePathSlashes(filePath);
  const isWindowsDrive = /^[a-zA-Z]:\//.test(normalized);
  const isUnc = normalized.startsWith("//");
  const leadingSlash = normalized.startsWith("/") && !isWindowsDrive && !isUnc;
  const parts: string[] = [];

  for (const part of normalized.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!leadingSlash && !isWindowsDrive && !isUnc) {
        parts.push(part);
      }
      continue;
    }
    parts.push(part);
  }

  const joined = parts.join("/");
  if (isWindowsDrive) return joined;
  if (isUnc) return `//${joined}`;
  return leadingSlash ? `/${joined}` : joined;
}

function isPathInside(candidate: string, root: string): boolean {
  const normalizedCandidate = normalizeLocalPath(candidate).replace(/\/+$/, "");
  const normalizedRoot = normalizeLocalPath(root).replace(/\/+$/, "");
  const useCaseInsensitive = /^[a-zA-Z]:\//.test(normalizedCandidate) || /^[a-zA-Z]:\//.test(normalizedRoot);
  const filePath = useCaseInsensitive ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  const rootPath = useCaseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
  return filePath === rootPath || filePath.startsWith(`${rootPath}/`);
}

function looksLikeRelativeFileHref(href: string): boolean {
  if (href.startsWith("#") || href.startsWith("?")) return false;
  if (href.startsWith("./") || href.startsWith("../")) return true;
  if (href.includes("/")) return true;
  return /(^|\/)\.?[^/]+\.[^/.]+$/.test(href);
}

function fileUrlToPath(href: string): string | null {
  try {
    const url = new URL(href);
    if (url.protocol !== "file:") return null;
    const pathname = safeDecode(url.pathname);
    if (url.hostname) {
      return `//${url.hostname}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
    }
    if (/^\/[a-zA-Z]:\//.test(pathname)) return pathname.slice(1);
    return pathname;
  } catch {
    return null;
  }
}

const INLINE_FILE_PREFIX = /^(?:\/(?!\/)|(?:data\/)?\.agent\/code\/|code\/|\.\/)/;
const INLINE_FILE_EXT = /\.[A-Za-z0-9]{1,12}$/;

function inlineFileBasename(text: string): string {
  return text.split("/").filter(Boolean).pop() ?? "";
}

/** A path written out in full: absolute, or the virtual code tree. Not `src/foo.cpp`. */
function explicitInlineFilePath(text: string): boolean {
  if (!text || text.length > 400 || text.endsWith("/")) return false;
  if (/[\s=<>*|{}]/.test(text) || text.includes("→") || text.includes("...")) return false;
  if (!INLINE_FILE_EXT.test(inlineFileBasename(text))) return false;
  return INLINE_FILE_PREFIX.test(text);
}

const CODE_HOME_DIR = /^(?:(?:data\/)?\.agent\/code\/home|code\/home)(?:\/|$)/;

function joinChild(dir: string, name: string): string {
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

/** `.../code/home` inside an absolute path, or null. */
function virtualHomeRoot(abs: string): string | null {
  for (const marker of ["/code/home", "/.agent/code/home"]) {
    const at = abs.indexOf(marker);
    if (at < 0) continue;
    const end = at + marker.length;
    if (abs.length === end || abs[end] === "/") return abs.slice(0, end);
  }
  return null;
}

function deeperThanCodeHome(abs: string): boolean {
  const root = virtualHomeRoot(abs);
  return !!root && abs.startsWith(`${root}/`) && abs.length > root.length + 1;
}

function commonDirectory(paths: string[]): string | null {
  if (paths.length === 0) return null;
  const parts = paths.map((path) => path.split("/"));
  const width = Math.min(...parts.map((part) => part.length));
  const shared: string[] = [];
  for (let i = 0; i < width; i += 1) {
    const bit = parts[0][i];
    if (!parts.every((part) => part[i] === bit)) break;
    shared.push(bit);
  }
  if (shared.length === 0) return null;
  if (paths[0].startsWith("/")) return `/${shared.filter(Boolean).join("/")}`;
  return shared.join("/");
}

/** A `code/home/.../` directory written in this message. Trailing slash required. */
function mentionedCodeDirectory(raw: string, cwd?: string): string | null {
  if (!raw.endsWith("/") || raw.includes("...") || /[\s=<>*|{}]/.test(raw)) return null;
  const stripped = raw.replace(/\/+$/, "");
  if (!CODE_HOME_DIR.test(stripped) && !stripped.startsWith("/")) return null;
  const resolved = resolveLocalFileHref(stripped, cwd);
  if (!resolved || !virtualHomeRoot(resolved)) return null;
  return resolved;
}

function bareFileName(raw: string): string | null {
  if (!raw || raw.includes("/") || raw.endsWith("/") || raw.length > 400) return null;
  if (/[\s=<>*|{}]/.test(raw) || raw.includes("→") || raw.includes("...")) return null;
  if (!INLINE_FILE_EXT.test(raw)) return null;
  return raw;
}

/**
 * Basename → the one full path named in this message.
 * A short name with no full path joins the shared `code/home/<dir>` prefix.
 * Two different paths with the same name leave the short name unlinked.
 * A prefix that is only `code/home` does not link short names.
 */
export function indexInlineFileMentions(markdown: string, cwd?: string): Map<string, string> {
  const found = new Map<string, string | null>();
  const directories: string[] = [];
  const bareNames: string[] = [];
  const re = /`([^`\n]+)`/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown))) {
    const raw = match[1].trim();
    if (explicitInlineFilePath(raw)) {
      const resolved = resolveLocalFileHref(raw, cwd);
      if (!resolved) continue;
      const base = inlineFileBasename(raw);
      const prev = found.get(base);
      if (prev === undefined) found.set(base, resolved);
      else if (prev !== resolved) found.set(base, null);
      continue;
    }
    const dir = mentionedCodeDirectory(raw, cwd);
    if (dir) {
      directories.push(dir);
      continue;
    }
    const bare = bareFileName(raw);
    if (bare) bareNames.push(bare);
  }
  const shared = commonDirectory(directories);
  if (shared && deeperThanCodeHome(shared)) {
    for (const base of bareNames) {
      if (found.get(base) === undefined) found.set(base, joinChild(shared, base));
    }
  }
  const mentions = new Map<string, string>();
  for (const [base, filePath] of found) {
    if (filePath) mentions.set(base, filePath);
  }
  return mentions;
}

/**
 * Inline code becomes a file only when it is itself a code-zone or absolute
 * path, or a bare filename that this same message already spelled out once.
 */
export function inlineCodeFilePath(
  text: string,
  cwd: string | undefined,
  mentions: ReadonlyMap<string, string>,
): string | null {
  const raw = text.replace(/\n$/, "").trim();
  if (!raw || raw.length > 400 || /[\s=<>*|{}]/.test(raw) || raw.includes("→") || raw.includes("...")) {
    return null;
  }
  if (raw.endsWith("/")) return null;
  const base = inlineFileBasename(raw);
  if (!INLINE_FILE_EXT.test(base)) return null;
  if (explicitInlineFilePath(raw)) return resolveLocalFileHref(raw, cwd);
  if (raw.includes("/")) return null;
  return mentions.get(base) ?? null;
}

export function resolveLocalFileHref(
  href: string | undefined,
  baseDir?: string,
  relativeRoot = baseDir,
): string | null {
  if (!href) return null;

  const cleanHref = href.split("#", 1)[0].split("?", 1)[0].trim();
  if (!cleanHref) return null;

  let candidate: string | null = null;
  let candidateKind: "absolute" | "relative" | null = null;
  const decodedHref = safeDecode(cleanHref);
  const isBackslashUncPath = decodedHref.startsWith("\\\\");
  const normalizedHref = normalizeFilePathSlashes(decodedHref);
  const lowerHref = normalizedHref.toLowerCase();

  if (lowerHref.startsWith("/api/") || lowerHref.startsWith("/_next/")) return null;
  if (!isBackslashUncPath && normalizedHref.startsWith("//")) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(normalizedHref) && !lowerHref.startsWith("file:") && !/^[a-zA-Z]:\//.test(normalizedHref)) {
    return null;
  }

  if (lowerHref.startsWith("file:")) {
    // Decode only the parsed pathname so encoded delimiters stay in the filename.
    candidate = fileUrlToPath(cleanHref);
    candidateKind = candidate ? "absolute" : null;
  } else if (/^[a-zA-Z]:\//.test(normalizedHref)) {
    candidate = normalizedHref;
    candidateKind = "absolute";
  } else if (normalizedHref.startsWith("/")) {
    candidate = normalizedHref;
    candidateKind = "absolute";
  } else if (baseDir && looksLikeRelativeFileHref(normalizedHref)) {
    candidate = `${normalizeFilePathSlashes(baseDir).replace(/\/+$/, "")}/${normalizedHref}`;
    candidateKind = "relative";
  }

  if (!candidate) return null;

  const filePath = stripLineSuffix(normalizeLocalPath(candidate));
  if (candidateKind === "relative" && relativeRoot && !isPathInside(filePath, relativeRoot)) return null;
  return filePath;
}

const PDF_PAGE_FRAGMENT = /^page=(\d+)$/i;

/**
 * Read the PDF Open Parameters page selector (`#page=12`) from a markdown href.
 *
 * Only the `page` fragment is understood; every other fragment is ignored so
 * that unknown anchors keep their previous behaviour. Returns null when the href
 * has no usable page fragment.
 */
export function parsePdfPageFragment(href: string | undefined): number | null {
  if (!href) return null;
  const hashIndex = href.indexOf("#");
  if (hashIndex === -1) return null;
  const match = href.slice(hashIndex + 1).trim().match(PDF_PAGE_FRAGMENT);
  if (!match) return null;
  const page = Number.parseInt(match[1], 10);
  return Number.isInteger(page) && page > 0 ? page : null;
}

/** Resolve a filesystem path without applying URL or source-location syntax. */
export function resolveLocalFilePath(filePath: string | undefined, baseDir?: string): string | null {
  if (!filePath) return null;

  const windowsStyle = /^[a-zA-Z]:[\\/]/.test(filePath) ||
    filePath.startsWith("\\\\") ||
    (baseDir !== undefined && (/^[a-zA-Z]:[\\/]/.test(baseDir) || baseDir.startsWith("\\\\")));
  const normalizeSlashes = (value: string) => windowsStyle ? value.replace(/\\/g, "/") : value;
  const normalizedPath = normalizeSlashes(filePath);
  const normalizedBase = baseDir ? normalizeSlashes(baseDir).replace(/\/+$/, "") : undefined;

  const isDriveAbsolute = /^[a-zA-Z]:\//.test(normalizedPath);
  const isUncAbsolute = normalizedPath.startsWith("//");
  let candidate: string;

  if (isDriveAbsolute || isUncAbsolute) {
    candidate = normalizedPath;
  } else if (normalizedPath.startsWith("/")) {
    const windowsRoot = normalizedBase?.match(/^([a-zA-Z]:)(?:\/|$)/)?.[1]
      ?? normalizedBase?.match(/^(\/\/[^/]+\/[^/]+)(?:\/|$)/)?.[1];
    candidate = windowsRoot ? `${windowsRoot}${normalizedPath}` : normalizedPath;
  } else {
    if (!normalizedBase) return null;
    candidate = `${normalizedBase}/${normalizedPath}`;
  }

  return normalizeLocalPath(candidate);
}
