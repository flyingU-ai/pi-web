"use client";

import { useEffect, useLayoutEffect, useState, useCallback, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { AtSign } from "lucide-react";
import { createPortal } from "react-dom";
import type { SessionInfo } from "@/lib/types";
import { listSessionFamilies, type SessionFamily } from "@/lib/session-family";
import { loadExplorerOpen, saveExplorerOpen } from "@/lib/file-explorer-state";
import { dispatchSessionRowContextMenu } from "@/lib/session-row-context-menu";
import { skillExpansionToCommand } from "@/lib/slash-display";
import { getProjectActivity, getRecentProjects, sessionsForProject } from "@/lib/project-groups";
import { workspaceKeyOf } from "@/lib/workspace-memory";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/i18n/format";
import { useI18n } from "@/hooks/useI18n";
import { PRODUCT_DISPLAY_NAME } from "@/lib/product";
import { useResizablePanel } from "@/hooks/useResizablePanel";
import { useScrollbarVisibility } from "@/hooks/useScrollbarVisibility";
import { DirectoryPicker } from "./DirectoryPicker";
import { DismissButton } from "./DismissButton";
import { getRelativeFilePath } from "@/lib/file-paths";
import { FileExplorer, type FileExplorerHandle } from "./FileExplorer";
import { SessionSearch } from "./SessionSearch";
import {
  assignSessionSeat,
  MAX_PAIR_GROUPS,
  notifyPairChange,
  PAIR_CHANGE_EVENT,
  readPairGroups,
  seatInfo,
  type SessionPairGroup,
} from "@/lib/session-pair";
import { mergePinMaps, pinSession, pinnedSessionIds, readPinsMap, unpinSession, writePinsMap } from "@/lib/session-pins";
import { orderSessionFamilies } from "@/lib/session-order";
import { readRemoteUiState, writeRemoteUiState } from "@/lib/ui-state-client";
import {
  assignSessionFolder,
  folderIdForIds,
  folderIdForSession,
  makeFolderId,
  normalizeFolderAssignments,
  normalizeFolders,
  projectNameFromPath,
  type SessionFolder,
} from "@/lib/session-folders";
import { messageForApiFailure } from "@/lib/admin-session-error";
import { mergeSessionCatalog } from "./session-catalog-helpers";

// Fixed row height for the session list. SessionItem renders at exactly this
// height, so the list can be windowed (only the visible slice is mounted).
const SESSION_LIST_ITEM_HEIGHT = 54;
// Breathing room between the pinned group and the rest. The gap is not a row, so
// virtualization offsets add it once, after the pinned block.
const SESSION_GROUP_GAP = 22;

const projectActionButton: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: 22,
  height: 22,
  padding: 0,
  border: "none",
  background: "transparent",
  color: "var(--text-muted)",
  cursor: "pointer",
  borderRadius: 5,
  fontSize: 15,
  lineHeight: 1,
  flexShrink: 0,
};

const moveMenuItem: CSSProperties = {
  display: "block",
  width: "100%",
  textAlign: "left",
  padding: "6px 8px",
  border: "none",
  background: "transparent",
  color: "var(--text)",
  fontSize: 12,
  cursor: "pointer",
  borderRadius: 6,
};

/** Keep the newer stamp per session id: both machines contribute activity. */
function mergeActivity(local: Record<string, number>, remote: Record<string, number>): Record<string, number> {
  const out = { ...local };
  for (const [id, stamp] of Object.entries(remote)) {
    if (!(out[id] >= stamp)) out[id] = stamp;
  }
  return out;
}

function browserPinStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

interface FileManagerAvailability {
  supported: boolean;
  reason: string | null;
  platform: string;
}

// Server error codes with a translation; any other code is shown verbatim.
const FILE_MANAGER_ERROR_KEYS: Record<string, string> = {
  remote: "sidebar.openInExplorerRemoteOnly",
  "unsupported-platform": "sidebar.openInExplorerUnsupported",
};

export function getSessionListIndices(count: number, scrollTop: number, viewportHeight: number, focusedIndex = -1): number[] {
  const overscan = 8;
  const visibleCount = Math.ceil((viewportHeight || 600) / SESSION_LIST_ITEM_HEIGHT) + overscan * 2;
  const start = Math.max(0, Math.min(Math.floor(scrollTop / SESSION_LIST_ITEM_HEIGHT) - overscan, count - visibleCount));
  const end = Math.min(count, start + visibleCount);
  const indices = Array.from({ length: end - start }, (_, offset) => start + offset);
  // Keep a focused row mounted so scrolling cannot discard an inline rename.
  if (focusedIndex >= 0 && focusedIndex < start) indices.unshift(focusedIndex);
  if (focusedIndex >= end && focusedIndex < count) indices.push(focusedIndex);
  return indices;
}

declare global {
  interface Window {
    piDesktop?: {
      selectDirectory: () => Promise<string | null>;
    };
  }
}

function ToolbarIconButton({
  onClick,
  title,
  disabled,
  skipHover,
  color,
  background = "none",
  marginRight,
  ariaPressed,
  children,
}: {
  onClick: () => void;
  title: string;
  disabled?: boolean;
  skipHover?: boolean;
  color: string;
  background?: string;
  marginRight?: number;
  ariaPressed?: boolean;
  children: ReactNode;
}) {
  const enter = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (disabled || skipHover) return;
    e.currentTarget.style.color = "var(--text-muted)";
    e.currentTarget.style.background = "var(--bg-hover)";
  };
  const leave = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (disabled || skipHover) return;
    e.currentTarget.style.color = color;
    e.currentTarget.style.background = background;
  };
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      aria-pressed={ariaPressed}
      style={{
        position: "relative",
        display: "flex", alignItems: "center", justifyContent: "center",
        width: 26, height: 26, padding: 0, marginRight,
        background,
        border: "none",
        color,
        cursor: disabled ? "default" : "pointer",
        borderRadius: 5,
        flexShrink: 0,
        opacity: disabled ? 0.6 : 1,
        transition: "color 0.3s, background 0.3s",
      }}
      onMouseEnter={enter}
      onMouseLeave={leave}
    >
      {children}
    </button>
  );
}

function sessionListUrl(summary: boolean, force: boolean): string {
  if (summary) return "/api/sessions?summary=1";
  if (force) return "/api/sessions?force=1";
  return "/api/sessions";
}

interface Props {
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean, entryId?: string, blockIndex?: number) => void;
  onNewSession?: (sessionId: string, cwd: string) => void;
  initialSessionId?: string | null;
  skipInitialProjectSelection?: boolean;
  onInitialRestoreDone?: () => void;
  refreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  onCwdChange?: (
    cwd: string | null,
    projectRoot?: string | null,
    projectKey?: string | null,
  ) => void;
  onOpenFile?: (filePath: string, fileName: string, options?: { sourceSessionId?: string | null; modeHint?: "diff" }) => void;
  onOpenTerminal?: (cwd: string) => void;
  explorerRefreshKey?: number;
  explorerTouchKey?: number;
  onExplorerRefresh?: () => void;
  onSessionMention?: (id: string, title: string) => void;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  onAtMentions?: (relativePaths: string[]) => void;
  /** Fired when a session that is not currently selected finishes running.
   *  Lets the app play a cross-workspace completion tone. */
  onBackgroundTaskDone?: () => void;
  onRunningSessionIdsChange?: (ids: Set<string>) => void;
  onSessionsChange?: (sessions: SessionInfo[]) => void;
  /** Admin + workspace key. Pins and the pair live in this browser under it. */
  storageScope?: string;
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  isMain: boolean;
}

interface WorktreeState {
  /** The cwd this data was fetched for — guards against stale responses */
  forCwd: string;
  projectRoot: string;
  /** Stable server-computed identity; never derive OS path semantics here. */
  projectKey: string;
  isGit: boolean;
  /** False when forCwd is a repo subdirectory — the switcher is hidden there
   *  because subdir sessions keep their own project identity */
  isTopLevel: boolean;
  /** Canonical path of the checkout containing forCwd, resolved server-side. */
  currentWorktreePath: string | null;
  worktrees: WorktreeEntry[];
}

interface ProjectSelection {
  root: string;
  key: string;
}

interface ValidatedProject {
  cwd: string;
  root: string;
  key: string;
}

const UNREAD_SESSIONS_STORAGE_KEY = "pi-web:unread-session-ids";
const LAST_CUSTOM_CWD_STORAGE_KEY = "pi-web:last-custom-cwd";
const SESSION_FOLDERS_STORAGE_KEY = "pi-web:session-folders";
const PROJECT_SESSION_PREVIEW = 5;
const PROJECT_SESSION_ROW_HEIGHT = 40;
const RECENT_SESSION_LIMIT = 10;

interface StoredFolderState {
  folders: SessionFolder[];
  folderAssignments: Record<string, string>;
  collapsedProjects: Record<string, boolean>;
  expandedProjects: Record<string, boolean>;
}

function loadStoredFolderState(scope: string): StoredFolderState {
  const blank: StoredFolderState = {
    folders: [],
    folderAssignments: {},
    collapsedProjects: {},
    expandedProjects: {},
  };
  if (typeof window === "undefined") return blank;
  try {
    const raw = window.localStorage.getItem(`${SESSION_FOLDERS_STORAGE_KEY}:${scope || "_none"}`);
    if (!raw) return blank;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const folders = normalizeFolders(parsed.folders);
    const folderAssignments = normalizeFolderAssignments(parsed.folderAssignments, folders);
    const collapsedProjects = parsed.collapsedProjects && typeof parsed.collapsedProjects === "object"
      ? Object.fromEntries(Object.entries(parsed.collapsedProjects as Record<string, unknown>).map(([k, v]) => [k, v === true]))
      : {};
    const expandedProjects = parsed.expandedProjects && typeof parsed.expandedProjects === "object"
      ? Object.fromEntries(Object.entries(parsed.expandedProjects as Record<string, unknown>).map(([k, v]) => [k, v === true]))
      : {};
    return { folders, folderAssignments, collapsedProjects, expandedProjects };
  } catch {
    return blank;
  }
}

function saveStoredFolderState(scope: string, state: StoredFolderState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${SESSION_FOLDERS_STORAGE_KEY}:${scope || "_none"}`, JSON.stringify(state));
  } catch {
    // Persistence is best-effort.
  }
}

interface SidebarProject {
  id: string;
  kind: "folder" | "unassigned";
  folderId?: string;
  name: string;
  cwd: string;
  families: SessionFamily[];
  activity: number;
}

function familySessionIds(family: SessionFamily): string[] {
  return [family.root.id, ...family.subagents.map((subagent) => subagent.id)];
}

function familyActivity(
  family: SessionFamily,
  completedAt: Record<string, number>,
  runStartedAt: Record<string, number>,
): number {
  let activity = Math.max(
    Date.parse(family.root.modified) || 0,
    Date.parse(family.latestModified) || 0,
  );
  for (const id of familySessionIds(family)) {
    const completed = completedAt[id];
    if (typeof completed === "number" && completed > activity) activity = completed;
    const started = runStartedAt[id];
    if (typeof started === "number" && started > activity) activity = started;
  }
  return activity;
}

function lastCustomCwdKey(): string {
  try {
    const admin = new URLSearchParams(window.location.search).get("admin") || "";
    const name = admin.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
    return `${LAST_CUSTOM_CWD_STORAGE_KEY}:${name && name !== "." && name !== ".." ? name : "_none"}`;
  } catch {
    return `${LAST_CUSTOM_CWD_STORAGE_KEY}:_none`;
  }
}
const RUNNING_SESSIONS_POLL_MS = 2500;
const SESSION_DETAILS_HYDRATION_DELAY_MS = 750;
const SESSION_PANE_DEFAULT_HEIGHT = 320;
const SESSION_PANE_MIN_HEIGHT = 80;
const EXPLORER_PANE_MIN_HEIGHT = 120;
const SESSION_PANE_MAX_HEIGHT = 1600;

function loadLastCustomCwd(): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(lastCustomCwdKey()) ?? "";
  } catch {
    return "";
  }
}

function saveLastCustomCwd(cwd: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(lastCustomCwdKey(), cwd);
  } catch {
    // Persistence is best-effort.
  }
}

function loadUnreadSessionIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(UNREAD_SESSIONS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return new Set(parsed.filter((id): id is string => typeof id === "string"));
    return new Set();
  } catch {
    return new Set();
  }
}

function saveUnreadSessionIds(ids: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    if (ids.size === 0) window.localStorage.removeItem(UNREAD_SESSIONS_STORAGE_KEY);
    else window.localStorage.setItem(UNREAD_SESSIONS_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

/** Substitute the home dir prefix with ~ (no path truncation — see PathLabel) */
function displayCwd(cwd: string, homeDir?: string): string {
  return (homeDir && cwd.startsWith(homeDir)) ? "~" + cwd.slice(homeDir.length) : cwd;
}

/**
 * Path label that ellipsizes on the LEFT, keeping the (most relevant) trailing
 * segments visible: "…orkspace/pi-web". Shows as much of the path as fits
 * instead of a fixed number of segments. The rtl container moves the ellipsis
 * to the left edge; the inner plaintext bidi isolation keeps the path itself
 * rendered strictly left-to-right (no punctuation reordering).
 */
function PathLabel({ text, style }: { text: string; style?: CSSProperties }) {
  return (
    <span
      style={{
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        display: "block",
        minWidth: 0,
        lineHeight: 1.35,
        direction: "rtl",
        textAlign: "left",
        ...style,
      }}
    >
      <span style={{ unicodeBidi: "plaintext" }}>{text}</span>
    </span>
  );
}

const DROPDOWN_ANIMATION_MS = 140;

function AnimatedDropdown({ open, children, style }: { open: boolean; children: ReactNode; style: CSSProperties }) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(open);

  useEffect(() => {
    let frame: number | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    if (open) {
      setMounted(true);
      setVisible(false);
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => setVisible(true));
      });
    } else {
      setVisible(false);
      timeout = setTimeout(() => setMounted(false), DROPDOWN_ANIMATION_MS);
    }

    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      if (timeout) clearTimeout(timeout);
    };
  }, [open]);

  if (!mounted) return null;

  return (
    <div
      style={{
        ...style,
        opacity: visible ? 1 : 0,
        transform: visible ? "translateY(0) scale(1)" : "translateY(-8px) scale(0.96)",
        transformOrigin: "top center",
        transition: `opacity ${DROPDOWN_ANIMATION_MS}ms ease, transform ${DROPDOWN_ANIMATION_MS}ms ease`,
        pointerEvents: open ? "auto" : "none",
      }}
    >
      {children}
    </div>
  );
}



const SCRAMBLE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*";

function useScramble(target: string, running: boolean): string {
  const [display, setDisplay] = useState(target);
  const frameRef = useRef<number | null>(null);
  const iterRef = useRef(0);

  useEffect(() => {
    if (!running) {
      setDisplay(target);
      return;
    }
    iterRef.current = 0;
    const totalFrames = target.length * 4;

    const step = () => {
      iterRef.current += 1;
      const progress = iterRef.current / totalFrames;
      const resolved = Math.floor(progress * target.length);

      setDisplay(
        target
          .split("")
          .map((char, i) => {
            if (char === " ") return " ";
            if (i < resolved) return char;
            return SCRAMBLE_CHARS[Math.floor(Math.random() * SCRAMBLE_CHARS.length)];
          })
          .join("")
      );

      if (iterRef.current < totalFrames) {
        frameRef.current = requestAnimationFrame(step);
      } else {
        setDisplay(target);
      }
    };

    frameRef.current = requestAnimationFrame(step);
    return () => { if (frameRef.current) cancelAnimationFrame(frameRef.current); };
  }, [target, running]);

  return display;
}

function PiWebTitle() {
  const [showVersion, setShowVersion] = useState(false);
  const [scrambling, setScrambling] = useState(false);
  const revertTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const target = showVersion ? `${process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0"}` : PRODUCT_DISPLAY_NAME;
  const display = useScramble(target, scrambling);

  const triggerScramble = useCallback((toVersion: boolean) => {
    setShowVersion(toVersion);
    setScrambling(true);
    setTimeout(() => setScrambling(false), (toVersion ? 6 : 8) * 4 * (1000 / 60) + 100);
  }, []);

  const handleClick = useCallback(() => {
    if (revertTimerRef.current) clearTimeout(revertTimerRef.current);

    const next = !showVersion;
    triggerScramble(next);

    if (next) {
      revertTimerRef.current = setTimeout(() => triggerScramble(false), 3000);
    }
  }, [showVersion, triggerScramble]);

  useEffect(() => () => { if (revertTimerRef.current) clearTimeout(revertTimerRef.current); }, []);

  return (
    <button
      onClick={handleClick}
      style={{
        background: "none", border: "none", padding: 0, cursor: "default",
        fontWeight: 700, fontSize: 15, letterSpacing: "-0.01em",
        color: showVersion ? "var(--accent)" : "var(--text)",
        fontFamily: "var(--font-mono)",
        minWidth: "6ch",
      }}
    >
      {display}
    </button>
  );
}

export function SessionSidebar({ selectedSessionId, onSelectSession, onNewSession, initialSessionId, skipInitialProjectSelection, onInitialRestoreDone, refreshKey, onSessionDeleted, selectedCwd: selectedCwdProp, onCwdChange, onOpenFile, onOpenTerminal, explorerRefreshKey, explorerTouchKey, onExplorerRefresh, onSessionMention, onAtMention, onAtMentions, onBackgroundTaskDone, onRunningSessionIdsChange, onSessionsChange, storageScope = "" }: Props) {
  const { t } = useI18n();
  const [allSessions, setAllSessions] = useState<SessionInfo[]>([]);
  // Tracked in a ref only: the version is compared against the polled value to
  // decide whether the list needs reloading, and no render reads it.
  const sessionListVersionRef = useRef<number | null>(null);
  const sessionLoadIdRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const [homeDir, setHomeDir] = useState<string>("");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [projectFilter, setProjectFilter] = useState("");
  const [wtFilter, setWtFilter] = useState("");
  const [customPathOpen, setCustomPathOpen] = useState(false);
  const [customPathValue, setCustomPathValue] = useState(loadLastCustomCwd);
  const [customPathError, setCustomPathError] = useState<string | null>(null);
  const [customPathValidating, setCustomPathValidating] = useState(false);
  const [validatedProject, setValidatedProject] = useState<ValidatedProject | null>(null);
  const [folderStateInit] = useState(() => loadStoredFolderState(storageScope));
  const [folders, setFolders] = useState<SessionFolder[]>(folderStateInit.folders);
  const [folderAssignments, setFolderAssignments] = useState<Record<string, string>>(folderStateInit.folderAssignments);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>(folderStateInit.collapsedProjects);
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>(folderStateInit.expandedProjects);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [newFolderCwd, setNewFolderCwd] = useState("");
  const [newFolderError, setNewFolderError] = useState<string | null>(null);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editingProjectName, setEditingProjectName] = useState("");
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [moveMenu, setMoveMenu] = useState<{ sessionId: string; x: number; y: number } | null>(null);
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);
  const pendingFolders = useRef(new Map<string, string>());
  const newFolderInputRef = useRef<HTMLInputElement>(null);
  const pendingMoveSessionRef = useRef<string | null>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  // Worktree switcher state
  const [worktreeState, setWorktreeState] = useState<WorktreeState | null>(null);
  const [wtDropdownOpen, setWtDropdownOpen] = useState(false);
  const [wtNewOpen, setWtNewOpen] = useState(false);
  const [wtNewBranch, setWtNewBranch] = useState("");
  const [wtError, setWtError] = useState<string | null>(null);
  const [wtBusy, setWtBusy] = useState(false);
  const [wtConfirmRemove, setWtConfirmRemove] = useState<string | null>(null);
  const [worktreeLoadingCwd, setWorktreeLoadingCwd] = useState<string | null>(null);
  const wtDropdownRef = useRef<HTMLDivElement>(null);
  const wtNewInputRef = useRef<HTMLInputElement>(null);
  const [explorerOpen, setExplorerOpen] = useState(true);
  const [explorerKey, setExplorerKey] = useState(0);
  const [explorerUploadBusy, setExplorerUploadBusy] = useState(false);
  const [explorerUploadDir, setExplorerUploadDir] = useState("");
  const [fileSearchOpen, setFileSearchOpen] = useState(false);
  const [sessionSearchOpen, setSessionSearchOpen] = useState(false);
  const [sessionSearchQuery, setSessionSearchQuery] = useState("");
  const sessionSearchActive = sessionSearchOpen && Boolean(sessionSearchQuery.trim());
  const [changesCount, setChangesCount] = useState(0);
  const [gitScopeActive, setGitScopeActive] = useState(false);
  const [changesCollapsed, setChangesCollapsed] = useState(true);
  const [explorerRefreshDone, setExplorerRefreshDone] = useState(false);
  const [fileManager, setFileManager] = useState<FileManagerAvailability | null>(null);
  const [fileManagerError, setFileManagerError] = useState<string | null>(null);
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => loadUnreadSessionIds());
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  const currentSuppressedCompletionSessionIdsRef = useRef<Set<string>>(new Set());
  const previousSuppressedCompletionSessionIdsRef = useRef<Set<string>>(new Set());
  // Once polling has delivered a snapshot it is the source of truth for
  // running state; late /api/sessions responses must not overwrite it.
  const runningPollAuthoritativeRef = useRef(false);
  const detailsHydrationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const explorerRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileExplorerRef = useRef<FileExplorerHandle>(null);

  // Virtualized session list: only the visible window of rows is mounted.
  const listScrollRef = useRef<HTMLDivElement>(null);
  const explorerScrollRef = useRef<HTMLDivElement>(null);
  useScrollbarVisibility(listScrollRef);
  useScrollbarVisibility(explorerScrollRef, explorerOpen && Boolean(selectedCwdProp || selectedCwd));
  const sessionPaneRef = useRef<HTMLDivElement>(null);
  const explorerSectionRef = useRef<HTMLDivElement>(null);
  const sessionPaneHeightRef = useRef(SESSION_PANE_DEFAULT_HEIGHT);
  const getDefaultSessionPaneHeight = useCallback(() => {
    if (!explorerOpen) return SESSION_PANE_DEFAULT_HEIGHT;
    const paneHeight = sessionPaneRef.current?.getBoundingClientRect().height;
    const explorerHeight = explorerSectionRef.current?.getBoundingClientRect().height;
    return paneHeight && explorerHeight
      ? Math.round((paneHeight + explorerHeight) / 2)
      : SESSION_PANE_DEFAULT_HEIGHT;
  }, [explorerOpen]);
  const getMaxSessionPaneHeight = useCallback(() => {
    if (!explorerOpen || !(selectedCwdProp || selectedCwd)) return SESSION_PANE_MAX_HEIGHT;
    const paneHeight = sessionPaneRef.current?.getBoundingClientRect().height ?? SESSION_PANE_DEFAULT_HEIGHT;
    const explorerHeight = explorerSectionRef.current?.getBoundingClientRect().height ?? EXPLORER_PANE_MIN_HEIGHT;
    return Math.max(
      SESSION_PANE_MIN_HEIGHT,
      paneHeight + explorerHeight - EXPLORER_PANE_MIN_HEIGHT,
    );
  }, [explorerOpen, selectedCwd, selectedCwdProp]);
  const sessionPaneResizer = useResizablePanel({
    ariaLabel: t("layout.resizeSidebarSections"),
    axis: "vertical",
    cssVariable: "--sidebar-session-pane-height",
    defaultWidth: SESSION_PANE_DEFAULT_HEIGHT,
    getDefaultWidth: getDefaultSessionPaneHeight,
    getMaxWidth: getMaxSessionPaneHeight,
    growthDirection: "down",
    maxWidth: SESSION_PANE_MAX_HEIGHT,
    minWidth: SESSION_PANE_MIN_HEIGHT,
    storageKey: "pi-web:sidebar-session-pane-height",
    widthRef: sessionPaneHeightRef,
  });
  const [listViewportH, setListViewportH] = useState(0);
  const [listScrollTop, setListScrollTop] = useState(0);
  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(null);
  const listScrollRafRef = useRef<number | null>(null);
  const listScrollTopRef = useRef(0);
  const renderedListScrollTopRef = useRef(0);
  const handleListScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    listScrollTopRef.current = e.currentTarget.scrollTop;
    if (listScrollRafRef.current != null) return;
    listScrollRafRef.current = requestAnimationFrame(() => {
      listScrollRafRef.current = null;
      const nextTop = Math.floor(listScrollTopRef.current / SESSION_LIST_ITEM_HEIGHT) * SESSION_LIST_ITEM_HEIGHT;
      if (renderedListScrollTopRef.current === nextTop) return;
      renderedListScrollTopRef.current = nextTop;
      setListScrollTop(nextTop);
    });
  }, []);
  useLayoutEffect(() => {
    const el = listScrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) setListViewportH(entry.contentRect.height);
    });
    ro.observe(el);
    setListViewportH(el.clientHeight);
    listScrollTopRef.current = el.scrollTop;
    renderedListScrollTopRef.current = Math.floor(el.scrollTop / SESSION_LIST_ITEM_HEIGHT) * SESSION_LIST_ITEM_HEIGHT;
    setListScrollTop(renderedListScrollTopRef.current);
    return () => ro.disconnect();
  }, [sessionSearchActive]);

  const loadSessions = useCallback(async (showLoading = false, force = false, summary = false) => {
    const loadId = ++sessionLoadIdRef.current;
    try {
      if (showLoading) setLoading(true);
      const res = await fetch(sessionListUrl(summary, force), {
        cache: "no-store",
      });
      if (!res.ok) {
        throw new Error(res.status === 401 || res.status === 403 ? t("sidebar.adminRequired") : await messageForApiFailure(res));
      }
      const data = await res.json() as {
        sessions: SessionInfo[];
        sessionListVersion: number;
        runningSessionIds?: string[];
        completionNotificationSuppressedSessionIds?: string[];
      };
      if (loadId !== sessionLoadIdRef.current) return;
      sessionListVersionRef.current = data.sessionListVersion;
      setAllSessions((current) => mergeSessionCatalog(current, data.sessions));
      // Treat the fetched running set as an initial fallback only. Once the
      // lightweight poll is live, a slow session-list fetch cannot overwrite it.
      if (!runningPollAuthoritativeRef.current) {
        currentSuppressedCompletionSessionIdsRef.current = new Set(
          data.completionNotificationSuppressedSessionIds ?? [],
        );
        setRunningSessionIds(new Set(data.runningSessionIds ?? []));
      }
      // Drop markers for deleted sessions and for subagents, whose completion
      // is intentionally silent even if an older client marked them unread.
      const unreadEligibleIds = new Set(
        data.sessions
          .filter((session) => session.relation?.kind !== "subagent")
          .map((session) => session.id),
      );
      setUnreadSessionIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set([...prev].filter((id) => unreadEligibleIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
      setError(null);
    } catch (e) {
      if (loadId === sessionLoadIdRef.current) setError(String(e));
    } finally {
      if (loadId === sessionLoadIdRef.current) setLoading(false);
    }
  }, [t]);

  const initialLoadDone = useRef(false);
  useEffect(() => {
    const isFirst = !initialLoadDone.current;
    initialLoadDone.current = true;
    let active = true;

    if (isFirst) {
      // Header/stat metadata is enough to select the URL session and paint the
      // sidebar. Hydrate exact counts, names, and first messages once the
      // selected chat has had a chance to start loading.
      void loadSessions(true, false, true).then(() => {
        if (!active) return;
        detailsHydrationTimerRef.current = setTimeout(() => {
          detailsHydrationTimerRef.current = null;
          if (active) void loadSessions(false, true);
        }, SESSION_DETAILS_HYDRATION_DELAY_MS);
      });
    } else {
      // Rename / generate-title / new-session bump refreshKey. A summary of
      // every growing jsonl would blank sibling names; a full listing is still
      // incremental per file and only hydrates the ones that actually changed.
      void loadSessions(false, true);
    }

    return () => {
      active = false;
      if (detailsHydrationTimerRef.current) {
        clearTimeout(detailsHydrationTimerRef.current);
        detailsHydrationTimerRef.current = null;
      }
    };
  }, [loadSessions, refreshKey]);

  // Browser storage is unavailable during server rendering. Restore the panel
  // preference after hydration so a collapsed explorer stays collapsed on reload.
  useEffect(() => {
    setExplorerOpen(loadExplorerOpen());
  }, []);

  // Only the server can raise a file-manager window, and only when the browser
  // runs on that same machine. Ask it once so the button can pick the right
  // label (Explorer / Finder / generic) and disable itself when unavailable.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/open-in-explorer")
      .then((res) => res.ok ? res.json() as Promise<FileManagerAvailability> : null)
      .then((data) => { if (!cancelled && data) setFileManager(data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // A failure belongs to the project it happened on.
  useEffect(() => {
    setFileManagerError(null);
  }, [selectedCwd, selectedCwdProp]);

  const openInFileManager = useCallback(async () => {
    const dir = selectedCwd ?? selectedCwdProp;
    if (!dir) return;
    try {
      const res = await fetch("/api/open-in-explorer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: dir }),
      });
      if (res.ok) {
        setFileManagerError(null);
        return;
      }
      const data = await res.json().catch(() => ({})) as { error?: string };
      setFileManagerError(data.error ?? `HTTP ${res.status}`);
    } catch (error) {
      setFileManagerError(error instanceof Error ? error.message : String(error));
    }
  }, [selectedCwd, selectedCwdProp]);

  const fileManagerLabel = t(
    fileManager?.platform === "darwin"
      ? "sidebar.openInFinder"
      : fileManager?.platform === "win32"
        ? "sidebar.openInExplorer"
        : "sidebar.openInFileManager",
  );
  const fileManagerUnavailable = fileManager?.supported === false;
  const fileManagerErrorMessage = fileManagerError
    ? t(FILE_MANAGER_ERROR_KEYS[fileManagerError] ?? fileManagerError)
    : null;

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadSessionIds(unreadSessionIds);
  }, [unreadSessionIds]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;

    const clearTimer = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };

    const schedule = () => {
      clearTimer();
      if (stopped || document.visibilityState !== "visible") return;
      timer = setTimeout(() => void poll(), RUNNING_SESSIONS_POLL_MS);
    };

    const poll = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      const current = new AbortController();
      controller?.abort();
      controller = current;
      try {
        const res = await fetch("/api/agent/running", {
          cache: "no-store",
          signal: current.signal,
        });
        if (!res.ok) return;
        const data = await res.json() as {
          sessionListVersion: number;
          runningSessionIds?: string[];
          completionNotificationSuppressedSessionIds?: string[];
        };
        if (stopped || controller !== current) return;
        runningPollAuthoritativeRef.current = true;
        currentSuppressedCompletionSessionIdsRef.current = new Set(
          data.completionNotificationSuppressedSessionIds ?? [],
        );
        setRunningSessionIds(new Set(data.runningSessionIds ?? []));
        if (data.sessionListVersion !== sessionListVersionRef.current) {
          // Reuse the invalidated cache; forcing a scan would change the version again.
          await loadSessions();
        }
      } catch {
        // Keep the last known state; the next visible-tab poll retries.
      } finally {
        if (controller === current) controller = null;
        schedule();
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void poll();
        return;
      }
      clearTimer();
      controller?.abort();
      controller = null;
    };

    void poll();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stopped = true;
      clearTimer();
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadSessions]);

  useEffect(() => {
    onRunningSessionIdsChange?.(runningSessionIds);
  }, [onRunningSessionIdsChange, runningSessionIds]);

  useEffect(() => {
    onSessionsChange?.(allSessions);
  }, [allSessions, onSessionsChange]);

  useEffect(() => {
    const previous = previousRunningSessionIdsRef.current;
    const completedInBackground = [...previous].filter((id) => !runningSessionIds.has(id) && id !== selectedSessionId);
    const knownSubagentIds = new Set(
      allSessions
        .filter((session) => session.relation?.kind === "subagent")
        .map((session) => session.id),
    );
    const completedWithNotifications = completedInBackground.filter(
      (id) => !previousSuppressedCompletionSessionIdsRef.current.has(id) && !knownSubagentIds.has(id),
    );
    const newlyRunning = [...runningSessionIds].filter((id) => !previous.has(id));

    if (completedWithNotifications.length > 0 || newlyRunning.length > 0) {
      setUnreadSessionIds((prev) => {
        const next = new Set(prev);
        runningSessionIds.forEach((id) => next.delete(id));
        completedWithNotifications.forEach((id) => next.add(id));
        return next;
      });
    }
    const hasUnlistedRunningSession = newlyRunning.some(
      (id) => !allSessions.some((session) => session.id === id),
    );
    const rootIdOf = (id: string): string => {
      const row = allSessions.find((session) => session.id === id);
      return row?.relation?.kind === "subagent" ? row.relation.parentSessionId : id;
    };
    // The first poll after mount sees every running session as "new". Stamping
    // those would lift half the list at once on a reload, so the baseline pass
    // only records what is already running.
    const isBaselinePoll = !runningSeenRef.current;
    runningSeenRef.current = true;

    if (!isBaselinePoll && newlyRunning.length > 0) {
      // Starting a run is what moves a row: the family gets the current time as
      // its activity, so it lands at the head of its group and stays there while
      // it streams (the value is frozen, not re-read from mtime).
      const startedAt = Date.now();
      const startedRoots = new Set(newlyRunning.map(rootIdOf));
      setRunStartedAt((current) => {
        const next = { ...current };
        for (const id of startedRoots) next[id] = startedAt;
        return next;
      });
    }
    // A run that ended anywhere (including the session you are looking at) keeps
    // its row at the head of its group. The unread/notification path above skips
    // the selected session; this one must not.
    const finished = [...previous].filter((id) => !runningSessionIds.has(id));
    if (!isBaselinePoll && finished.length > 0) {
      const finishedAt = Date.now();
      const finishedRoots = new Set(finished.map(rootIdOf));
      setCompletedAt((current) => {
        const next = { ...current };
        for (const id of finishedRoots) {
          if (knownSubagentIds.has(id)) continue;
          next[id] = finishedAt;
        }
        return next;
      });
      setRunStartedAt((current) => {
        const next = { ...current };
        for (const id of finishedRoots) delete next[id];
        return next;
      });
    }
    if (completedInBackground.length > 0 || hasUnlistedRunningSession) {
      loadSessions(false, false);
    }
    if (completedWithNotifications.length > 0) {
      onBackgroundTaskDone?.();
    }

    previousRunningSessionIdsRef.current = runningSessionIds;
    previousSuppressedCompletionSessionIdsRef.current = new Set(
      [...runningSessionIds].filter(
        (id) => currentSuppressedCompletionSessionIdsRef.current.has(id) || knownSubagentIds.has(id),
      ),
    );
  }, [runningSessionIds, selectedSessionId, allSessions, loadSessions, onBackgroundTaskDone]);

  useEffect(() => {
    if (!selectedSessionId) return;
    setUnreadSessionIds((prev) => {
      if (!prev.has(selectedSessionId)) return prev;
      const next = new Set(prev);
      next.delete(selectedSessionId);
      return next;
    });
  }, [selectedSessionId]);

  useEffect(() => {
    if (explorerRefreshKey !== undefined) setExplorerKey((k) => k + 1);
  }, [explorerRefreshKey]);

  useEffect(() => {
    fetch("/api/home").then((r) => r.json()).then((d: { home?: string }) => {
      if (d.home) setHomeDir(d.home);
    }).catch(() => {});
  }, []);

  const restoredRef = useRef(false);

  const projectSelection = useCallback((root: string, key: string): ProjectSelection => ({
    root,
    key,
  }), []);

  /** Resolve both display root and stable identity from server-provided data. */
  const projectFor = useCallback((cwd: string | null): ProjectSelection | null => {
    if (!cwd) return null;
    // /api/cwd/validate resolves identity before a custom path becomes active,
    // preventing one render with a raw path key from looking like a switch.
    if (validatedProject?.cwd === cwd) {
      return projectSelection(validatedProject.root, validatedProject.key);
    }
    if (worktreeState && worktreeState.forCwd === cwd) {
      return projectSelection(worktreeState.projectRoot, worktreeState.projectKey);
    }
    // Any path in the loaded worktree list belongs to that project — covers
    // worktrees without sessions, so switching to them keeps the row mounted.
    if (worktreeState?.worktrees.some((w) => w.path === cwd)) {
      return projectSelection(worktreeState.projectRoot, worktreeState.projectKey);
    }
    const match = allSessions.find((session) => (
      session.cwd === cwd || (session.projectRoot ?? session.cwd) === cwd
    ));
    return match
      ? projectSelection(match.projectRoot ?? match.cwd, workspaceKeyOf(match))
      : projectSelection(cwd, cwd);
  }, [validatedProject, worktreeState, allSessions, projectSelection]);

  // A worktree/session refresh can hydrate the stable key without changing
  // cwd, so notify when either changes. The parent treats same-cwd key changes
  // as identity hydration rather than a workspace switch.
  const lastNotifiedProjectRef = useRef<{ cwd: string | null; key: string | null } | null>(null);
  useEffect(() => {
    const project = projectFor(selectedCwd);
    const previous = lastNotifiedProjectRef.current;
    if (previous?.cwd === selectedCwd && previous.key === (project?.key ?? null)) return;
    lastNotifiedProjectRef.current = { cwd: selectedCwd, key: project?.key ?? null };
    onCwdChange?.(
      selectedCwd,
      project?.root ?? null,
      project?.key ?? null,
    );
  }, [selectedCwd, onCwdChange, projectFor]);

  // Sync the worktree switcher to the selected session's cwd. Sessions of all
  // worktrees in a project share one list, so clicking a session from another
  // worktree should move the effective cwd there. Only fires when the prop
  // value changes, so a manual switcher change is not snapped back.
  const lastSyncedCwdPropRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedCwdProp && selectedCwdProp !== lastSyncedCwdPropRef.current) {
      lastSyncedCwdPropRef.current = selectedCwdProp;
      setSelectedCwd(selectedCwdProp);
    }
  }, [selectedCwdProp]);

  // Load worktrees for the current effective cwd
  const [wtRefreshKey, setWtRefreshKey] = useState(0);
  useLayoutEffect(() => {
    if (!selectedCwd) {
      setWorktreeState(null);
      setWorktreeLoadingCwd(null);
      return;
    }
    let cancelled = false;
    setWorktreeLoadingCwd(selectedCwd);
    fetch(`/api/worktrees?cwd=${encodeURIComponent(selectedCwd)}`)
      .then((r) => r.json())
      .then((d: { projectRoot?: string; projectKey?: string; isGit?: boolean; isTopLevel?: boolean; currentWorktreePath?: string | null; worktrees?: WorktreeEntry[]; error?: string }) => {
        if (cancelled) return;
        setWorktreeLoadingCwd(null);
        if (d.error || !d.projectRoot) {
          setWorktreeState(null);
          return;
        }
        setWorktreeState({
          forCwd: selectedCwd,
          projectRoot: d.projectRoot,
          projectKey: d.projectKey ?? d.projectRoot,
          isGit: d.isGit ?? false,
          isTopLevel: d.isTopLevel ?? false,
          currentWorktreePath: d.currentWorktreePath ?? null,
          worktrees: d.worktrees ?? [],
        });
      })
      .catch(() => {
        if (!cancelled) {
          setWorktreeLoadingCwd(null);
          setWorktreeState(null);
        }
      });
    return () => { cancelled = true; };
  }, [selectedCwd, wtRefreshKey, refreshKey]);

  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    if (allSessions.length === 0 || skipInitialProjectSelection) return;

    if (selectedCwd === null) {
      // If restoring a session, set cwd to match that session
      if (initialSessionId && !restoredRef.current) {
        restoredRef.current = true;
        const target = allSessions.find((s) => s.id === initialSessionId);
        if (target) {
          setSelectedCwd(target.cwd);
          onSelectSession(target, true);
          return;
        }
        // Session not found — notify parent so it can show the placeholder
        onInitialRestoreDone?.();
      }
      const projects = getRecentProjects(allSessions);
      if (projects.length > 0) setSelectedCwd(projects[0].root);
    }
  }, [allSessions, selectedCwd, initialSessionId, skipInitialProjectSelection, onSelectSession, onInitialRestoreDone]);

  // Prefer an exact UI selection while a refetch is in flight. Once the
  // response catches up, the server-resolved path handles Windows case and
  // separator differences without teaching the browser OS path semantics.
  const currentWorktree = worktreeState
    ? worktreeState.worktrees.find((worktree) => worktree.path === selectedCwd)
      ?? (worktreeState.forCwd === selectedCwd && worktreeState.currentWorktreePath
        ? worktreeState.worktrees.find((worktree) => worktree.path === worktreeState.currentWorktreePath)
        : undefined)
      ?? worktreeState.worktrees.find((worktree) => worktree.isMain)
    : undefined;
  const currentWorktreePath = currentWorktree?.path ?? null;

  const commitCustomPath = useCallback(async (candidate?: string, { remember = true } = {}) => {
    const path = (candidate ?? customPathValue).trim();
    if (!path || customPathValidating) return;

    setCustomPathValidating(true);
    setCustomPathError(null);
    try {
      const res = await fetch("/api/cwd/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: path }),
      });
      const data = await res.json().catch(() => ({})) as {
        cwd?: string;
        projectRoot?: string;
        projectKey?: string;
        error?: string;
      };
      if (!res.ok || data.error || !data.cwd || !data.projectRoot || !data.projectKey) {
        setCustomPathError(data.error ?? `HTTP ${res.status}`);
        return;
      }
      setValidatedProject({
        cwd: data.cwd,
        root: data.projectRoot,
        key: data.projectKey,
      });
      if (remember) {
        saveLastCustomCwd(data.cwd);
        setCustomPathValue(data.cwd);
      }
      setNewFolderCwd(data.cwd);
      setSelectedCwd(data.cwd);
      setCustomPathOpen(false);
      setDropdownOpen(false);
    } catch (e) {
      setCustomPathError(e instanceof Error ? e.message : String(e));
    } finally {
      setCustomPathValidating(false);
    }
  }, [customPathValue, customPathValidating]);

  const handleCustomPathClick = useCallback(() => {
    if (creatingFolder && newFolderCwd.trim()) setCustomPathValue(newFolderCwd.trim());
    setCustomPathOpen(true);
    setCustomPathError(null);
    setDropdownOpen(false);
  }, [creatingFolder, newFolderCwd]);
  const handleDefaultCwd = useCallback(async () => {
    try {
      const res = await fetch("/api/default-cwd", { method: "POST" });
      const data = await res.json() as { cwd?: string; error?: string };
      // Select it like any other directory, so validation, project identity and
      // the file allow-list all go through /api/cwd/validate. It is not a path
      // the user typed, so the custom-path picker does not remember it.
      if (data.cwd) await commitCustomPath(data.cwd, { remember: false });
    } catch {
      // ignore
    }
  }, [commitCustomPath]);

  const handleCreateWorktree = useCallback(async () => {
    const branch = wtNewBranch.trim();
    if (!branch || wtBusy || !worktreeState) return;
    setWtBusy(true);
    setWtError(null);
    try {
      const res = await fetch("/api/worktrees", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: worktreeState.projectRoot, branch }),
      });
      const data = await res.json().catch(() => ({})) as { path?: string; error?: string };
      if (!res.ok || data.error || !data.path) {
        setWtError(data.error ?? `HTTP ${res.status}`);
        return;
      }
      setWtNewOpen(false);
      setWtNewBranch("");
      setWtDropdownOpen(false);
      // Optimistically register the new worktree so projectFor() resolves
      // it to the main repo before the refetch lands (keeps AppShell from
      // treating the new cwd as a different project).
      setWorktreeState((prev) => prev ? {
        ...prev,
        forCwd: data.path!,
        currentWorktreePath: data.path!,
        worktrees: [...prev.worktrees, { path: data.path!, branch, isMain: false }],
      } : prev);
      setSelectedCwd(data.path);
      setWtRefreshKey((k) => k + 1);
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setWtBusy(false);
    }
  }, [wtNewBranch, wtBusy, worktreeState]);

  const handleRemoveWorktree = useCallback(async (path: string, force: boolean) => {
    if (!worktreeState || wtBusy) return;
    setWtBusy(true);
    setWtError(null);
    try {
      const res = await fetch("/api/worktrees", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: worktreeState.projectRoot, path, force }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; dirty?: boolean };
      if (!res.ok) {
        if (data.dirty && !force) {
          // Dirty worktree — ask the user to confirm a force removal
          setWtConfirmRemove(path);
          return;
        }
        setWtError(data.error ?? `HTTP ${res.status}`);
        return;
      }
      setWtConfirmRemove(null);
      if (currentWorktreePath === path) setSelectedCwd(worktreeState.projectRoot);
      setWtRefreshKey((k) => k + 1);
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setWtBusy(false);
    }
  }, [worktreeState, wtBusy, currentWorktreePath]);

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
        setProjectFilter("");
      }
      if (wtDropdownRef.current && !wtDropdownRef.current.contains(e.target as Node)) {
        setWtDropdownOpen(false);
        setWtNewOpen(false);
        setWtNewBranch("");
        setWtError(null);
        setWtConfirmRemove(null);
        setWtFilter("");
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees.
  const handleSelectSessionFromList = useCallback((s: SessionInfo, entryId?: string, blockIndex?: number) => {
    setAllSessions((current) => current.some((session) => session.id === s.id) ? current : [s, ...current]);
    if (s.cwd) setSelectedCwd(s.cwd);
    const assigned = folderIdForSession(folderAssignments, s.id);
    setActiveFolderId(assigned);
    onSelectSession(s, false, entryId, blockIndex);
  }, [onSelectSession, folderAssignments]);

  const startDraft = useCallback((cwd: string, folderId?: string | null) => {
    if (!cwd || !onNewSession) return;
    // Generate a temporary UUID client-side — no backend call needed.
    // Pi will be spawned lazily when the user sends the first message.
    const tempId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    if (folderId) {
      // Match AppShell's draft key; bound abandoned drafts without timing out long edits.
      const pending = pendingFolders.current;
      if (pending.size >= 64) pending.delete(pending.keys().next().value!);
      pending.set(`new:${tempId}:${cwd}`, folderId);
    }
    onNewSession(tempId, cwd);
  }, [onNewSession]);

  const handleNewSession = useCallback(() => {
    if (selectedCwd) startDraft(selectedCwd, activeFolderId);
  }, [selectedCwd, startDraft, activeFolderId]);

  const recentProjects = useMemo(() => getRecentProjects(allSessions), [allSessions]);
  const showProjectFilter = recentProjects.length > 8;
  const visibleProjects = useMemo(() => {
    const query = projectFilter.trim().toLowerCase();
    return query
      ? recentProjects.filter((project) => project.root.toLowerCase().includes(query))
      : recentProjects;
  }, [projectFilter, recentProjects]);

  // Sessions of every worktree in the selected project are shown together
  const selectedProject = useMemo(() => projectFor(selectedCwd), [projectFor, selectedCwd]);

  // Per-project activity counts (running / unread) for the workspace selector.
  // Uses the same stable server key as the project list and filtering.
  const projectActivity = useMemo(
    () => getProjectActivity(allSessions, runningSessionIds, unreadSessionIds),
    [allSessions, runningSessionIds, unreadSessionIds],
  );

  // Any activity in a project other than the one currently selected — shown as
  // a dot on the (collapsed) selector button so it is visible without opening
  // the dropdown.
  const hasOtherWorkspaceActivity = useMemo(
    () => [...projectActivity.entries()].some(
      ([key, { running, unread }]) => key !== selectedProject?.key && (running > 0 || unread > 0),
    ),
    [projectActivity, selectedProject],
  );

  const filteredSessions = useMemo(
    () => selectedProject ? sessionsForProject(allSessions, selectedProject.key) : allSessions,
    [allSessions, selectedProject],
  );
  const showWorktreeSwitcher = Boolean(
    worktreeState?.isGit
    && worktreeState.isTopLevel
    && selectedCwd
    && selectedProject?.key === worktreeState.projectKey
  );
  const worktreeGuide = selectedCwd
    && worktreeState
    && selectedProject?.key === worktreeState.projectKey
    && !showWorktreeSwitcher
    ? (worktreeState.isGit
        ? {
             label: t("sidebar.openRepoRoot"),
             title: t("sidebar.openRepoRootTitle"),
          }
        : null)
    : null;
  const worktreeLoading = Boolean(selectedCwd && worktreeLoadingCwd === selectedCwd);
  const inactiveWorktreeSelector = worktreeGuide
    ?? (worktreeLoading && !showWorktreeSwitcher
      ? {
           label: t("sidebar.worktrees"),
           title: t("sidebar.checkingWorktrees"),
        }
      : null);


  const [pinnedIds, setPinnedIds] = useState<string[]>(() => pinnedSessionIds(storageScope, browserPinStorage()));
  // Recency that makes a row move without a write to its JSONL: the moment a run
  // started (and stopped streaming-shuffling) and the moment one finished. Kept
  // in React state so ordering re-runs at once.
  const [completedAt, setCompletedAt] = useState<Record<string, number>>({});
  // Families whose run is in flight: root id → the time the run started, used as
  // their activity so the row sits at the head instead of chasing mtime.
  const [runStartedAt, setRunStartedAt] = useState<Record<string, number>>({});
  // First poll only records what is already running; see the effect below.
  const runningSeenRef = useRef(false);
  const [pairGroups, setPairGroups] = useState<SessionPairGroup[]>([]);
  const [pairMenu, setPairMenu] = useState<{ sessionId: string; x: number; y: number } | null>(null);
  const [recentFolderId, setRecentFolderId] = useState<string | null>(null);
  // Shared per-admin copy: read once on mount / scope change, write through on
  // edit. Until that read lands the local copy is pushed, so both stay equal.
  const remoteStateReadyRef = useRef(false);
  const remotePushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    let cancelled = false;
    remoteStateReadyRef.current = false;
    void readRemoteUiState().then((remote) => {
      if (cancelled || !remote) return;
      const storage = browserPinStorage();
      const merged = mergePinMaps(readPinsMap(storage), remote.pins);
      writePinsMap(merged, storage);
      setPinnedIds(pinnedSessionIds(storageScope, storage));
      if (remote.unread.length) {
        setUnreadSessionIds((prev) => new Set([...prev, ...remote.unread]));
      }
      setCompletedAt((prev) => mergeActivity(prev, remote.completedAt));
      if (remote.folders.length || Object.keys(remote.folderAssignments).length) {
        setFolders(remote.folders);
        setFolderAssignments(remote.folderAssignments);
      }
      remoteStateReadyRef.current = true;
    });
    return () => {
      cancelled = true;
    };
  }, [storageScope]);
  useEffect(() => {
    if (!remoteStateReadyRef.current) return;
    if (remotePushTimerRef.current) clearTimeout(remotePushTimerRef.current);
    remotePushTimerRef.current = setTimeout(() => {
      remotePushTimerRef.current = null;
      void writeRemoteUiState({
        pins: readPinsMap(browserPinStorage()),
        unread: [...unreadSessionIds],
        completedAt,
        folders,
        folderAssignments,
      });
    }, 1200);
    return () => {
      if (remotePushTimerRef.current) clearTimeout(remotePushTimerRef.current);
    };
  }, [pinnedIds, unreadSessionIds, completedAt, folders, folderAssignments]);
  useEffect(() => {
    saveStoredFolderState(storageScope, {
      folders,
      folderAssignments,
      collapsedProjects,
      expandedProjects,
    });
  }, [storageScope, folders, folderAssignments, collapsedProjects, expandedProjects]);
  useEffect(() => {
    const pending = pendingFolders.current;
    return () => pending.clear();
  }, [storageScope]);
  useEffect(() => {
    const onPromoted = (event: Event) => {
      const { draftKey, sessionId } = (event as CustomEvent).detail ?? {};
      const folderId = pendingFolders.current.get(draftKey);
      if (!folderId || typeof sessionId !== "string" || !sessionId) return;
      pendingFolders.current.delete(draftKey);
      if (!folders.some((folder) => folder.id === folderId)) return;
      setFolderAssignments((prev) => prev[sessionId] ? prev : assignSessionFolder(prev, sessionId, folderId));
    };
    window.addEventListener("pi:session-promoted", onPromoted);
    return () => window.removeEventListener("pi:session-promoted", onPromoted);
  }, [folders]);
  useEffect(() => {
    if (!moveMenu && !pairMenu) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMoveMenu(null);
        setPairMenu(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moveMenu, pairMenu]);
  useEffect(() => {
    setPinnedIds(pinnedSessionIds(storageScope, browserPinStorage()));
    setPairGroups(readPairGroups(storageScope, browserPinStorage()));
  }, [storageScope]);
  useEffect(() => {
    const refresh = () => setPairGroups(readPairGroups(storageScope, browserPinStorage()));
    window.addEventListener(PAIR_CHANGE_EVENT, refresh);
    return () => window.removeEventListener(PAIR_CHANGE_EVENT, refresh);
  }, [storageScope]);
  const orderedFamilies = useMemo(
    () => orderSessionFamilies(listSessionFamilies(filteredSessions), {
      pinnedIds,
      completedAt,
      runStartedAt: new Map(Object.entries(runStartedAt)),
    }),
    [filteredSessions, pinnedIds, completedAt, runStartedAt],
  );
  const sessionFamilies = orderedFamilies.families;
  const pinnedCount = orderedFamilies.pinnedCount;
  const showGroupGap = pinnedCount > 0 && pinnedCount < sessionFamilies.length;
  const rowTop = (index: number) => (
    index * SESSION_LIST_ITEM_HEIGHT + (showGroupGap && index >= pinnedCount ? SESSION_GROUP_GAP : 0)
  );

  const virtualIndices = useMemo(() => getSessionListIndices(
    sessionFamilies.length,
    listScrollTop,
    listViewportH,
    sessionFamilies.findIndex((family) => family.root.id === focusedSessionId),
  ), [focusedSessionId, listScrollTop, listViewportH, sessionFamilies]);

  const allFamilies = useMemo(() => listSessionFamilies(allSessions), [allSessions]);

  const projectViews = useMemo<SidebarProject[]>(() => {
    const folderById = new Map(folders.map((folder) => [folder.id, folder]));
    const explicitGroups = new Map<string, SessionFamily[]>();
    const unassigned: SessionFamily[] = [];
    for (const family of allFamilies) {
      const assigned = folderIdForIds(folderAssignments, familySessionIds(family));
      const folder = assigned ? folderById.get(assigned) : undefined;
      if (!folder) {
        unassigned.push(family);
        continue;
      }
      const list = explicitGroups.get(folder.id) ?? [];
      list.push(family);
      explicitGroups.set(folder.id, list);
    }
    const orderOptions = {
      pinnedIds,
      completedAt,
      runStartedAt: new Map(Object.entries(runStartedAt)),
    };
    const views: SidebarProject[] = [];
    for (const folder of folders) {
      const families = orderSessionFamilies(explicitGroups.get(folder.id) ?? [], orderOptions).families;
      const sessionActivity = families.length
        ? families.reduce((max, family) => Math.max(max, familyActivity(family, completedAt, runStartedAt)), 0)
        : 0;
      views.push({
        id: `folder:${folder.id}`,
        kind: "folder",
        folderId: folder.id,
        name: folder.name,
        cwd: folder.cwd || families[0]?.root.cwd || "",
        families,
        // A newly created project stays visible at the top until real activity takes over.
        activity: Math.max(sessionActivity, folder.createdAt ?? 0),
      });
    }
    views.sort((a, b) => b.activity - a.activity || a.name.localeCompare(b.name));
    const orderedUnassigned = orderSessionFamilies(unassigned, orderOptions).families;
    if (orderedUnassigned.length > 0) {
      views.push({
        id: "unassigned",
        kind: "unassigned",
        name: t("sidebar.unclassified"),
        cwd: "",
        families: orderedUnassigned,
        activity: orderedUnassigned.reduce(
          (max, family) => Math.max(max, familyActivity(family, completedAt, runStartedAt)),
          0,
        ),
      });
    }
    return views;
  }, [allFamilies, folders, folderAssignments, pinnedIds, completedAt, runStartedAt, t]);

  useEffect(() => {
    if (!recentFolderId) return;
    const timer = window.setTimeout(() => setRecentFolderId(null), 20000);
    return () => window.clearTimeout(timer);
  }, [recentFolderId]);

  const openNewFolderForm = useCallback((sessionToMove?: string) => {
    pendingMoveSessionRef.current = sessionToMove ?? null;
    setNewFolderCwd(selectedCwd ?? loadLastCustomCwd() ?? selectedProject?.root ?? "");
    setNewFolderName("");
    setNewFolderError(null);
    setCreatingFolder(true);
    setEditingProjectId(null);
    setMoveMenu(null);
    requestAnimationFrame(() => newFolderInputRef.current?.focus());
  }, [selectedProject, selectedCwd]);

  const commitNewFolder = useCallback(() => {
    const name = newFolderName.trim();
    if (!name) {
      setNewFolderError(t("sidebar.folderNameRequired"));
      return;
    }
    const cwd = (newFolderCwd.trim() || selectedCwd || loadLastCustomCwd() || selectedProject?.root || "");
    const folder: SessionFolder = {
      id: makeFolderId(),
      name: name.slice(0, 80),
      cwd,
      createdAt: Date.now(),
    };
    setFolders((prev) => (prev.length >= 60 ? prev : [...prev, folder]));
    setCollapsedProjects((prev) => ({ ...prev, [`folder:${folder.id}`]: false }));
    const pendingMove = pendingMoveSessionRef.current;
    pendingMoveSessionRef.current = null;
    if (pendingMove) setFolderAssignments((prev) => assignSessionFolder(prev, pendingMove, folder.id));
    setCreatingFolder(false);
    setNewFolderName("");
    setNewFolderError(null);
    setRecentFolderId(folder.id);
    if (cwd) setSelectedCwd(cwd);
    setActiveFolderId(folder.id);
  }, [newFolderName, newFolderCwd, selectedCwd, selectedProject, t]);

  const toggleProject = useCallback((project: SidebarProject) => {
    if (project.kind === "folder") {
      if (project.cwd) setSelectedCwd(project.cwd);
      setActiveFolderId(project.folderId ?? null);
    }
    setCollapsedProjects((prev) => ({ ...prev, [project.id]: !prev[project.id] }));
  }, []);

  const createSessionInProject = useCallback(async (project: SidebarProject) => {
    if (project.kind !== "folder" || !onNewSession) return;
    let cwd = project.cwd || selectedCwd || "";
    if (!cwd) {
      try {
        const res = await fetch("/api/default-cwd", { method: "POST" });
        const data = await res.json() as { cwd?: string };
        if (data.cwd) cwd = data.cwd;
      } catch {
        // fall through; without a cwd no session can start
      }
    }
    if (!cwd) return;
    if (project.folderId && !project.cwd) {
      setFolders((prev) => prev.map((folder) => (
        folder.id === project.folderId && !folder.cwd ? { ...folder, cwd } : folder
      )));
    }
    setSelectedCwd(cwd);
    setCollapsedProjects((prev) => ({ ...prev, [project.id]: false }));
    if (project.folderId) setActiveFolderId(project.folderId);
    startDraft(cwd, project.folderId);
  }, [onNewSession, selectedCwd, startDraft]);

  const startRenameProject = useCallback((project: SidebarProject) => {
    if (project.kind !== "folder") return;
    setEditingProjectId(project.id);
    setEditingProjectName(project.name);
    setCreatingFolder(false);
  }, []);

  const commitRenameProject = useCallback((project: SidebarProject) => {
    const name = editingProjectName.trim();
    setEditingProjectId(null);
    if (!name || project.kind !== "folder" || !project.folderId) return;
    setFolders((prev) => prev.map((folder) => (
      folder.id === project.folderId ? { ...folder, name: name.slice(0, 80) } : folder
    )));
  }, [editingProjectName]);

  const deleteProjectFolder = useCallback((project: SidebarProject) => {
    if (project.kind !== "folder" || !project.folderId) return;
    if (!window.confirm(t("sidebar.deleteFolderConfirm", { name: project.name }))) return;
    const folderId = project.folderId;
    setFolders((prev) => prev.filter((folder) => folder.id !== folderId));
    setFolderAssignments((prev) => {
      const next: Record<string, string> = {};
      for (const [sessionId, assigned] of Object.entries(prev)) {
        if (assigned !== folderId) next[sessionId] = assigned;
      }
      return next;
    });
    setActiveFolderId((current) => (current === folderId ? null : current));
    setEditingProjectId(null);
  }, [t]);

  const moveSessionToFolder = useCallback((sessionId: string, folderId: string | null) => {
    setFolderAssignments((prev) => assignSessionFolder(prev, sessionId, folderId));
  }, []);

  const handleMoveClick = useCallback((sessionId: string, event: React.MouseEvent) => {
    event.stopPropagation();
    event.preventDefault();
    setMoveMenu({ sessionId, x: event.clientX, y: event.clientY });
  }, []);

  const assignPair = useCallback((
    sessionId: string,
    groupId: number | null,
    seat: "master" | "slave" | null,
  ) => {
    const next = assignSessionSeat(storageScope, sessionId, groupId, seat, browserPinStorage());
    setPairGroups(next);
    notifyPairChange();
    setPairMenu(null);
  }, [storageScope]);

  const handlePairClick = useCallback((sessionId: string, event: React.MouseEvent) => {
    event.stopPropagation();
    event.preventDefault();
    setPairMenu({ sessionId, x: event.clientX, y: event.clientY });
  }, []);

  const renderFamilyRow = (family: SessionFamily, keyPrefix: string, nested = false) => {
    const familySessions = [family.root, ...family.subagents];
    const displaySession = family.latestModified === family.root.modified
      ? family.root
      : { ...family.root, modified: family.latestModified };
    const seat = seatInfo(pairGroups, family.root.id);
    return (
      <SessionItem
        key={`${keyPrefix}:${family.root.id}`}
        variant="tree"
        nested={nested}
        session={displaySession}
        isSelected={familySessions.some((session) => session.id === selectedSessionId)}
        isRunning={familySessions.some((session) => runningSessionIds.has(session.id))}
        isUnread={familySessions.some((session) => unreadSessionIds.has(session.id))}
        isPinned={familySessions.some((session) => pinnedIds.includes(session.id))}
        pairSeat={seat?.seat ?? null}
        pairLabel={seat?.label ?? null}
        onPairClick={(event) => handlePairClick(family.root.id, event)}
        onTogglePin={() => {
          const storage = browserPinStorage();
          const next = familySessions.some((session) => pinnedIds.includes(session.id))
            ? unpinSession(storageScope, family.root.id, storage)
            : pinSession(storageScope, family.root.id, storage);
          setPinnedIds(next);
        }}
        onClick={() => handleSelectSessionFromList(family.root)}
        onMoveClick={(event) => handleMoveClick(family.root.id, event)}
        onDragStart={(event) => {
          event.dataTransfer.setData("application/x-pi-session", family.root.id);
          event.dataTransfer.effectAllowed = "move";
        }}
        onSessionMention={onSessionMention}
        onRenamed={() => { void loadSessions(false, true); }}
        onDeleted={(id) => {
          setAllSessions((current) => current.filter((row) => (
            row.id !== id
            && !(row.relation?.kind === "subagent" && row.relation.parentSessionId === id)
          )));
          onSessionDeleted?.(id);
        }}
        onDeleteFailed={() => { void loadSessions(false, false, true); }}
        onDeleteSettled={() => { void loadSessions(false, false, true); }}
      />
    );
  };

  return (
    <div
      ref={sessionPaneResizer.panelRef}
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        overflow: "hidden",
        "--sidebar-session-pane-height": `${sessionPaneResizer.width}px`,
      } as CSSProperties}
    >
      <style>{`
        @container session-row (max-width: 205px) { .session-msg-unit { display: none; } }
        @container session-row (max-width: 175px) { .session-row-count { display: none; } }
      `}</style>
      {customPathOpen && (
        <DirectoryPicker
          initialPath={customPathValue}
          busy={customPathValidating}
          error={customPathError}
          onCancel={() => {
            setCustomPathOpen(false);
            setCustomPathError(null);
          }}
          onSelect={(path) => void commitCustomPath(path)}
        />
      )}
      {/* Header */}
      <div
        style={{
          padding: "12px 10px 10px",
          borderBottom: "1px solid var(--border)",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
          <PiWebTitle />
          <div style={{ display: "flex", gap: 6 }}>
            <button
              onClick={handleNewSession}
              disabled={!selectedCwd}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                background: "var(--bg-hover)",
                border: "1px solid var(--border)",
                color: selectedCwd ? "var(--text-muted)" : "var(--text-dim)",
                cursor: selectedCwd ? "pointer" : "not-allowed",
                height: 32,
                paddingLeft: 10,
                paddingRight: 12,
                borderRadius: 7,
                fontSize: 12,
                fontWeight: 500,
                letterSpacing: "-0.01em",
                flexShrink: 0,
                transition: "background 0.12s, color 0.12s, border-color 0.12s",
              }}
             title={selectedCwd ? t("sidebar.newSessionTitle", { path: selectedCwd }) : t("sidebar.selectProject")}
              onMouseEnter={(e) => {
                if (!selectedCwd) return;
                e.currentTarget.style.background = "var(--bg-selected)";
                e.currentTarget.style.color = "var(--accent)";
                e.currentTarget.style.borderColor = "rgba(37,99,235,0.35)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "var(--bg-hover)";
                e.currentTarget.style.color = selectedCwd ? "var(--text-muted)" : "var(--text-dim)";
                e.currentTarget.style.borderColor = "var(--border)";
              }}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <line x1="6" y1="1" x2="6" y2="11" />
                <line x1="1" y1="6" x2="11" y2="6" />
              </svg>
              {t("sidebar.new")}
            </button>
            <button
              type="button"
              onClick={() => {
                setSessionSearchOpen((open) => !open);
                setWtDropdownOpen(false);
              }}
              title={t("sidebar.toggleSessionSearch")}
              aria-label={t("sidebar.toggleSessionSearch")}
              aria-expanded={sessionSearchOpen}
              aria-controls="session-search-input"
              className={`flex h-[32px] w-[32px] shrink-0 cursor-pointer items-center justify-center rounded-[7px] border border-border hover:bg-bg-selected focus-visible:outline-2 focus-visible:outline-accent ${sessionSearchOpen ? "bg-bg-selected text-accent" : "bg-bg-hover text-text-muted"}`}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
              </svg>
            </button>
          </div>
        </div>

        {sessionSearchOpen && (
          <input
            id="session-search-input"
            type="search"
            autoFocus
            value={sessionSearchQuery}
            maxLength={200}
            aria-label={t("sidebar.searchSessions")}
            placeholder={t("sidebar.searchSessions")}
            onChange={(event) => setSessionSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                setSessionSearchQuery("");
              }
            }}
            className="mt-[6px] block h-[29px] w-full min-w-0 rounded-[7px] border border-border bg-bg px-[10px] text-xs text-text focus:outline-2 focus:outline-accent"
          />
        )}

        {/* Worktree switcher — shown only for git projects at a checkout top
            level (repo subdirs keep their own project identity, so switching
            from them would jump projects). Rendered whenever the selected cwd
            belongs to the loaded project (not just when forCwd matches), so
            switching between worktrees of one project keeps the row mounted
            instead of flickering while data refetches: all worktrees of a
            project share the same list anyway. */}
        {!sessionSearchOpen && showWorktreeSwitcher && (() => {
          if (!worktreeState) return null;
          const showWtFilter = worktreeState.worktrees.length >= 8;
          const visibleWorktrees = showWtFilter && wtFilter.trim()
            ? worktreeState.worktrees.filter((w) =>
                (w.branch ?? displayCwd(w.path, homeDir)).toLowerCase().includes(wtFilter.trim().toLowerCase()))
            : worktreeState.worktrees;
          return (
            <div ref={wtDropdownRef} style={{ position: "relative", marginTop: 6 }}>
              <button
                onClick={() => setWtDropdownOpen((v) => !v)}
                 title={currentWorktree ? t("sidebar.switchWorktreeTitle", { path: currentWorktree.path }) : t("sidebar.switchWorktree")}
                style={{
                  width: "100%",
                  height: 29,
                  boxSizing: "border-box",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "0 10px",
                  background: "var(--bg-hover)",
                  border: "1px solid var(--border)",
                  borderRadius: 7,
                  cursor: "pointer",
                  fontSize: 11,
                  lineHeight: 1.35,
                  color: "var(--text-muted)",
                  textAlign: "left",
                }}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: currentWorktree && !currentWorktree.isMain ? "var(--accent)" : "var(--text-dim)" }}>
                  <line x1="6" y1="3" x2="6" y2="15" />
                  <circle cx="18" cy="6" r="3" />
                  <circle cx="6" cy="18" r="3" />
                  <path d="M18 9a9 9 0 0 1-9 9" />
                </svg>
                <PathLabel
                  text={currentWorktree ? (currentWorktree.branch ?? displayCwd(currentWorktree.path, homeDir)) : "…"}
                  style={{ flex: 1, fontFamily: "var(--font-mono)", color: "var(--text)" }}
                />
                {currentWorktree?.isMain && (
                   <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>{t("sidebar.main")}</span>
                )}
                {worktreeState.worktrees.length > 1 && (
                  <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>
                    {worktreeState.worktrees.length}
                  </span>
                )}
                <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <polyline points="2 3.5 5 6.5 8 3.5" />
                </svg>
              </button>

              <AnimatedDropdown
                open={wtDropdownOpen}
                style={{
                  position: "absolute",
                  top: "calc(100% + 4px)",
                  left: 0,
                  right: 0,
                  zIndex: 100,
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  boxShadow: "0 6px 20px rgba(0,0,0,0.10)",
                  overflow: "hidden",
                }}
              >
                  {showWtFilter && (
                    <div style={{ padding: "6px 8px", borderBottom: "1px solid var(--border)" }}>
                      <input
                        value={wtFilter}
                        onChange={(e) => setWtFilter(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            setWtFilter("");
                            setWtDropdownOpen(false);
                          }
                        }}
                        placeholder={t("sidebar.filterWorktrees")}
                        autoFocus
                        style={{
                          width: "100%",
                          fontSize: 11,
                          fontFamily: "var(--font-mono)",
                          padding: "5px 8px",
                          border: "1px solid var(--border)",
                          borderRadius: 5,
                          outline: "none",
                          background: "var(--bg)",
                          color: "var(--text)",
                          boxSizing: "border-box",
                        }}
                      />
                    </div>
                  )}
                  <div style={{ maxHeight: "min(40vh, 300px)", overflowY: "auto" }}>
                    {visibleWorktrees.map((wt) => {
                      const isCurrent = wt.path === currentWorktreePath;
                      if (wtConfirmRemove === wt.path) {
                        return (
                          <div key={wt.path} style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", borderBottom: "1px solid var(--border)", background: "rgba(239,68,68,0.06)" }}>
                            <span style={{ flex: 1, fontSize: 11, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {t("sidebar.forceRemoveCheckout")}
                            </span>
                            <button
                              onClick={() => void handleRemoveWorktree(wt.path, true)}
                              disabled={wtBusy}
                              style={{ padding: "3px 9px", background: "#ef4444", border: "none", borderRadius: 5, color: "#fff", fontSize: 11, fontWeight: 600, cursor: "pointer", flexShrink: 0 }}
                            >
                              {t("sidebar.force")}
                            </button>
                            <button
                              onClick={() => setWtConfirmRemove(null)}
                              style={{ padding: "3px 9px", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 5, color: "var(--text-muted)", fontSize: 11, cursor: "pointer", flexShrink: 0 }}
                            >
                              {t("sidebar.cancel")}
                            </button>
                          </div>
                        );
                      }
                      return (
                        <div
                          key={wt.path}
                          className="wt-row"
                          style={{ display: "flex", alignItems: "center", borderBottom: "1px solid var(--border)" }}
                        >
                          <button
                            onClick={() => {
                              setSelectedCwd(wt.path);
                              setWtDropdownOpen(false);
                              setWtError(null);
                              setWtFilter("");
                            }}
                            title={wt.path}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              display: "flex",
                              alignItems: "center",
                              gap: 7,
                              padding: "8px 10px",
                              background: "var(--bg)",
                              border: "none",
                              color: isCurrent ? "var(--text)" : "var(--text-muted)",
                              cursor: "pointer",
                              textAlign: "left",
                              fontSize: 11,
                              fontFamily: "var(--font-mono)",
                            }}
                          >
                            {isCurrent ? (
                              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                                <polyline points="1.5 5 4 7.5 8.5 2.5" />
                              </svg>
                            ) : (
                              <span style={{ width: 10, flexShrink: 0 }} />
                            )}
                            <PathLabel text={wt.branch ?? displayCwd(wt.path, homeDir)} style={{ flex: 1 }} />
                            {wt.isMain && <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>{t("sidebar.main")}</span>}
                          </button>
                          {!wt.isMain && (
                            <button
                              onClick={() => void handleRemoveWorktree(wt.path, false)}
                              disabled={wtBusy}
                               title={t("sidebar.removeWorktreeTitle", { path: wt.path })}
                              style={{
                                display: "flex", alignItems: "center", justifyContent: "center",
                                width: 34, height: 28, padding: 0, marginRight: 4,
                                background: "none", border: "none",
                                color: "var(--text-dim)", cursor: "pointer",
                                borderRadius: 5, flexShrink: 0,
                                transition: "color 0.12s, background 0.12s",
                              }}
                              onMouseEnter={(e) => { e.currentTarget.style.color = "#ef4444"; e.currentTarget.style.background = "rgba(239,68,68,0.08)"; }}
                              onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
                            >
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <polyline points="3 6 5 6 21 6" />
                                <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                                <path d="M10 11v6M14 11v6" />
                                <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                              </svg>
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {showWtFilter && visibleWorktrees.length === 0 && wtFilter.trim() && (
                      <div style={{ padding: "8px 10px", fontSize: 11, color: "var(--text-dim)" }}>{t("sidebar.noMatchingWorktrees")}</div>
                    )}
                  </div>

                  {!wtNewOpen ? (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setWtNewOpen(true);
                        setWtError(null);
                        setTimeout(() => wtNewInputRef.current?.focus(), 0);
                      }}
                      title={t("sidebar.createWorktreeTitle")}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 7,
                        width: "100%",
                        padding: "8px 10px",
                        background: "none",
                        border: "none",
                        color: "var(--text-muted)",
                        cursor: "pointer",
                        textAlign: "left",
                        fontSize: 11,
                      }}
                    >
                      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" style={{ flexShrink: 0 }}>
                        <line x1="5" y1="1" x2="5" y2="9" />
                        <line x1="1" y1="5" x2="9" y2="5" />
                      </svg>
                       <span>{t("sidebar.newWorktree")}</span>
                    </button>
                  ) : (
                    <div style={{ padding: "6px 8px" }}>
                      <input
                        ref={wtNewInputRef}
                        value={wtNewBranch}
                        onChange={(e) => {
                          setWtNewBranch(e.target.value);
                          setWtError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleCreateWorktree();
                          }
                          if (e.key === "Escape") {
                            setWtNewOpen(false);
                            setWtNewBranch("");
                            setWtError(null);
                          }
                        }}
                         placeholder={t("sidebar.branchName")}
                        style={{
                          width: "100%",
                          fontSize: 11,
                          fontFamily: "var(--font-mono)",
                          padding: "5px 8px",
                          border: "1px solid var(--accent)",
                          borderRadius: 5,
                          outline: "none",
                          background: "var(--bg)",
                          color: "var(--text)",
                          boxSizing: "border-box",
                        }}
                      />
                      <div style={{ display: "flex", gap: 5, marginTop: 5 }}>
                        <button
                          onClick={() => void handleCreateWorktree()}
                          disabled={wtBusy || !wtNewBranch.trim()}
                          style={{
                            flex: 1,
                            padding: "4px 0",
                            background: "var(--accent)",
                            border: "none",
                            borderRadius: 5,
                            color: "var(--accent-contrast)",
                            fontSize: 11,
                            fontWeight: 600,
                            cursor: wtBusy || !wtNewBranch.trim() ? "not-allowed" : "pointer",
                            opacity: wtBusy || !wtNewBranch.trim() ? 0.65 : 1,
                          }}
                        >
                           {wtBusy ? t("sidebar.creating") : t("sidebar.create")}
                        </button>
                        <button
                          onClick={() => { setWtNewOpen(false); setWtNewBranch(""); setWtError(null); }}
                          style={{
                            flex: 1,
                            padding: "4px 0",
                            background: "var(--bg-hover)",
                            border: "1px solid var(--border)",
                            borderRadius: 5,
                            color: "var(--text-muted)",
                            fontSize: 11,
                            cursor: "pointer",
                          }}
                        >
                           {t("sidebar.cancel")}
                        </button>
                      </div>
                    </div>
                  )}
                  {wtError && (
                    <div style={{
                      padding: "5px 10px 8px",
                      color: "#dc2626",
                      fontSize: 11,
                      lineHeight: 1.35,
                      overflowWrap: "anywhere",
                    }}>
                      {wtError}
                    </div>
                  )}
              </AnimatedDropdown>
            </div>
          );
        })()}
        {!sessionSearchOpen && inactiveWorktreeSelector && (
          <button
            type="button"
            aria-disabled="true"
            tabIndex={-1}
            title={inactiveWorktreeSelector.title}
            style={{
              width: "100%",
              height: 29,
              boxSizing: "border-box",
              marginTop: 6,
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "0 10px",
              border: "1px solid var(--border)",
              borderRadius: 7,
              background: "var(--bg-hover)",
              color: "var(--text-dim)",
              fontSize: 11,
              lineHeight: 1.35,
              whiteSpace: "nowrap",
              textAlign: "left",
              cursor: "default",
              opacity: 0.82,
            }}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{inactiveWorktreeSelector.label}</span>
          </button>
        )}
      </div>

      {/* Session list */}
      <div
        ref={sessionPaneRef}
        style={{
          display: "flex",
          flexDirection: "column",
          flex: explorerOpen && (selectedCwdProp || selectedCwd)
            ? "0 1 var(--sidebar-session-pane-height, 320px)"
            : "1 1 auto",
          minHeight: SESSION_PANE_MIN_HEIGHT,
          overflow: "hidden",
        }}
      >
        <SessionSearch open={sessionSearchOpen} query={sessionSearchQuery} selectedSessionId={selectedSessionId} onSelectSession={handleSelectSessionFromList}>
        <div
          ref={listScrollRef}
          onScroll={handleListScroll}
          className="scrollbar-subtle"
          style={{
            flex: "1 1 auto",
            minHeight: 0,
            overflowY: "auto",
            padding: "4px 0 10px",
          }}
        >
        {loading && (
          <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 12 }}>
            {t("sidebar.loading")}
          </div>
        )}
        {error && (
          <div style={{ padding: "12px 14px", color: "#f87171", fontSize: 12 }}>
            {error}
          </div>
        )}
        {!loading && !error && projectViews.length === 0 && (
          <div style={{ padding: "16px 14px", color: "var(--text-muted)", fontSize: 12 }}>
            {t("sidebar.noSessions")}
          </div>
        )}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "2px 12px 4px" }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: "var(--text-dim)", letterSpacing: "0.05em" }}>
            {t("sidebar.projects")}
          </span>
          <button
            type="button"
            onClick={() => openNewFolderForm()}
            title={t("sidebar.newProject")}
            aria-label={t("sidebar.newProject")}
            style={{
              display: "inline-flex", alignItems: "center", justifyContent: "center",
              width: 22, height: 22, padding: 0,
              borderRadius: 6,
              border: "none",
              background: "transparent",
              color: "var(--text-muted)",
              cursor: "pointer",
              fontSize: 17,
              lineHeight: 1,
            }}
          >
            +
          </button>
        </div>
        {creatingFolder && (
          <div style={{ margin: "2px 8px 8px", padding: 8, borderRadius: 10, border: "1px solid color-mix(in srgb, var(--accent) 35%, var(--border))", background: "var(--bg)", boxShadow: "0 2px 8px rgba(0,0,0,0.04)" }}>
            <div style={{ display: "flex", gap: 5 }}>
              <input
                ref={newFolderInputRef}
                value={newFolderName}
                onChange={(event) => { setNewFolderName(event.target.value); setNewFolderError(null); }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitNewFolder();
                  if (event.key === "Escape") { pendingMoveSessionRef.current = null; setCreatingFolder(false); setNewFolderError(null); }
                }}
                placeholder={t("sidebar.projectName")}
                maxLength={80}
                style={{
                  flex: 1, minWidth: 0, boxSizing: "border-box", height: 30,
                  padding: "0 8px", borderRadius: 7,
                  border: "1px solid var(--border)", background: "var(--bg)",
                  color: "var(--text)", fontSize: 12, outline: "none",
                }}
              />
              <button
                type="button"
                onClick={commitNewFolder}
                style={{
                  height: 30, padding: "0 11px", borderRadius: 7,
                  border: "none", background: "var(--accent)",
                  color: "var(--accent-contrast)", cursor: "pointer", fontSize: 12, fontWeight: 600,
                  flexShrink: 0,
                }}
              >
                {t("sidebar.create")}
              </button>
              <button
                type="button"
                onClick={() => { pendingMoveSessionRef.current = null; setCreatingFolder(false); setNewFolderError(null); }}
                title={t("sidebar.cancel")}
                aria-label={t("sidebar.cancel")}
                style={{ width: 30, height: 30, padding: 0, borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text-muted)", cursor: "pointer", flexShrink: 0 }}
              >
                ×
              </button>
            </div>
            {newFolderError && (
              <div style={{ marginTop: 5, fontSize: 11, color: "#ef4444" }}>{newFolderError}</div>
            )}
          </div>
        )}
        {projectViews.map((project) => {
          const collapsed = Boolean(collapsedProjects[project.id]) && editingProjectId !== project.id;
          const showAll = Boolean(expandedProjects[project.id]);
          const visibleFamilies = showAll ? project.families : project.families.slice(0, PROJECT_SESSION_PREVIEW);
          const hiddenCount = project.families.length - visibleFamilies.length;
          const containsSelected = project.families.some((family) => (
            family.root.id === selectedSessionId
            || family.subagents.some((subagent) => subagent.id === selectedSessionId)
          ));
          const isDropTarget = dragOverProjectId === project.id;
          const running = project.families.reduce((count, family) => (
            count + familySessionIds(family).filter((id) => runningSessionIds.has(id)).length
          ), 0);
          const unread = project.families.reduce((count, family) => (
            count + familySessionIds(family).filter((id) => unreadSessionIds.has(id)).length
          ), 0);
          const isEditing = editingProjectId === project.id;
          const isUnassigned = project.kind === "unassigned";
          const isRecent = Boolean(project.folderId && recentFolderId === project.folderId);
          return (
            <div
              key={project.id}
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes("application/x-pi-session")) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                if (dragOverProjectId !== project.id) setDragOverProjectId(project.id);
              }}
              onDragLeave={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setDragOverProjectId((current) => (current === project.id ? null : current));
              }}
              onDrop={(event) => {
                event.preventDefault();
                const sessionId = event.dataTransfer.getData("application/x-pi-session");
                if (sessionId) {
                  moveSessionToFolder(sessionId, project.kind === "folder" && project.folderId ? project.folderId : null);
                }
                setDragOverProjectId(null);
              }}
              style={{
                margin: "1px 6px",
                borderRadius: 10,
                background: isDropTarget
                  ? "color-mix(in srgb, var(--accent) 14%, transparent)"
                  : isRecent
                    ? "color-mix(in srgb, var(--accent) 6%, transparent)"
                    : "transparent",
                transition: "background 0.12s",
              }}
            >
              <div
                className="project-row"
                onClick={() => toggleProject(project)}
                title={project.kind === "folder" ? (project.cwd || project.name) : project.name}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                  minHeight: 32,
                  padding: "2px 4px 2px 2px",
                  borderRadius: 9,
                  cursor: "pointer",
                  background: containsSelected && collapsed ? "var(--bg-hover)" : "transparent",
                }}
              >
                <span style={{ display: "inline-flex", width: 16, height: 16, alignItems: "center", justifyContent: "center", color: "var(--text-dim)", flexShrink: 0, transform: collapsed ? "rotate(-90deg)" : "none", transition: "transform 0.12s" }}>
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="2 3.5 5 6.5 8 3.5" />
                  </svg>
                </span>
                {isUnassigned ? (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: "var(--text-dim)" }}>
                    <path d="M4 13l2.5-7h11L20 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-5Z" />
                    <path d="M4 13h5l1 2h4l1-2h5" />
                  </svg>
                ) : (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: isRecent ? "var(--accent)" : "var(--text-muted)" }}>
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
                  </svg>
                )}
                {isEditing ? (
                  <input
                    value={editingProjectName}
                    onChange={(event) => setEditingProjectName(event.target.value)}
                    onClick={(event) => event.stopPropagation()}
                    onBlur={() => commitRenameProject(project)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") commitRenameProject(project);
                      if (event.key === "Escape") setEditingProjectId(null);
                    }}
                    autoFocus
                    maxLength={80}
                    style={{
                      flex: 1, minWidth: 0, height: 24, padding: "0 5px",
                      borderRadius: 5, border: "1px solid var(--accent)",
                      background: "var(--bg)", color: "var(--text)", fontSize: 12, outline: "none",
                    }}
                  />
                ) : (
                  <span style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontSize: 13,
                    fontWeight: containsSelected ? 600 : 500,
                    color: isUnassigned ? "var(--text-muted)" : "var(--text)",
                  }}>
                    {project.name}
                  </span>
                )}
                {isRecent && (
                  <span style={{
                    flexShrink: 0,
                    fontSize: 9,
                    fontWeight: 700,
                    color: "var(--accent)",
                    background: "color-mix(in srgb, var(--accent) 12%, transparent)",
                    padding: "1px 5px",
                    borderRadius: 99,
                    letterSpacing: "0.03em",
                  }}>
                    {t("sidebar.newBadge")}
                  </span>
                )}
                {showProjectActivity({ running, unread }, t)}
                {!isUnassigned && (
                  <span className="project-row-actions" style={{ display: "inline-flex", alignItems: "center", gap: 1, flexShrink: 0 }}>
                    <button
                      type="button"
                      onClick={(event) => { event.stopPropagation(); startRenameProject(project); }}
                      title={t("sidebar.rename")}
                      aria-label={t("sidebar.rename")}
                      className="project-action-btn"
                      style={projectActionButton}
                    >
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      onClick={(event) => { event.stopPropagation(); deleteProjectFolder(project); }}
                      title={t("sidebar.deleteFolder")}
                      aria-label={t("sidebar.deleteFolder")}
                      className="project-action-btn"
                      style={projectActionButton}
                    >
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="3 6 5 6 21 6" />
                        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                      </svg>
                    </button>
                  </span>
                )}
              </div>
              {!collapsed && (
                <div style={{ paddingBottom: 4 }}>
                  {visibleFamilies.map((family) => renderFamilyRow(family, project.id, true))}
                  {hiddenCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setExpandedProjects((prev) => ({ ...prev, [project.id]: true }))}
                      style={{
                        display: "block", width: "calc(100% - 28px)", textAlign: "left",
                        margin: "2px 0 2px 22px", padding: "4px 8px", borderRadius: 7,
                        border: "none", background: "transparent",
                        color: "var(--text-dim)", cursor: "pointer", fontSize: 11,
                      }}
                    >
                      {t("sidebar.showMoreSessions", { count: hiddenCount })}
                    </button>
                  )}
                  {showAll && project.families.length > PROJECT_SESSION_PREVIEW && (
                    <button
                      type="button"
                      onClick={() => setExpandedProjects((prev) => ({ ...prev, [project.id]: false }))}
                      style={{
                        display: "block", width: "calc(100% - 28px)", textAlign: "left",
                        margin: "2px 0 2px 22px", padding: "4px 8px", borderRadius: 7,
                        border: "none", background: "transparent",
                        color: "var(--text-dim)", cursor: "pointer", fontSize: 11,
                      }}
                    >
                      {t("sidebar.showFewerSessions")}
                    </button>
                  )}
                  {!isUnassigned && (
                    <button
                      type="button"
                      className="project-new-session"
                      onClick={() => { void createSessionInProject(project); }}
                      title={t("sidebar.newSessionTitle", { path: project.cwd || project.name })}
                      style={{
                        display: "flex", alignItems: "center", gap: 6,
                        width: "calc(100% - 28px)", margin: "2px 0 2px 22px",
                        padding: "5px 8px", borderRadius: 8,
                        border: "1px dashed transparent", background: "transparent",
                        color: "var(--text-dim)", cursor: "pointer", fontSize: 12, textAlign: "left",
                      }}
                    >
                      <span style={{ display: "inline-flex", width: 16, height: 16, alignItems: "center", justifyContent: "center", fontSize: 15, lineHeight: 1, flexShrink: 0 }}>+</span>
                      {project.families.length === 0 ? t("sidebar.newFirstSession") : t("sidebar.newSession")}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        </div>
        </SessionSearch>
      </div>

      {moveMenu && typeof document !== "undefined" && createPortal(
        <div
          onMouseDown={(event) => { if (event.target === event.currentTarget) setMoveMenu(null); }}
          style={{ position: "fixed", inset: 0, zIndex: 1990 }}
        >
          <div
            role="menu"
            style={{
              position: "absolute",
              left: Math.max(8, Math.min(moveMenu.x, window.innerWidth - 236)),
              top: Math.max(8, Math.min(moveMenu.y, window.innerHeight - 300)),
              width: 224,
              maxHeight: 320,
              overflowY: "auto",
              padding: 4,
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: 10,
              boxShadow: "0 10px 30px rgba(0,0,0,0.18)",
            }}
          >
            <div style={{ padding: "5px 8px", fontSize: 11, color: "var(--text-dim)" }}>{t("sidebar.moveToProject")}</div>
            <button
              type="button"
              onClick={() => { moveSessionToFolder(moveMenu.sessionId, null); setMoveMenu(null); }}
              className="move-menu-item"
              style={moveMenuItem}
            >
              {t("sidebar.autoWorkspaceGroup")}
            </button>
            {folders.map((folder) => (
              <button
                key={folder.id}
                type="button"
                onClick={() => { moveSessionToFolder(moveMenu.sessionId, folder.id); setMoveMenu(null); }}
                className="move-menu-item"
                style={moveMenuItem}
                title={folder.cwd}
              >
                {folder.name}
              </button>
            ))}
            <button
              type="button"
              onClick={() => { const sessionId = moveMenu.sessionId; setMoveMenu(null); openNewFolderForm(sessionId); }}
              className="move-menu-item"
              style={{ ...moveMenuItem, color: "var(--accent)", borderTop: "1px solid var(--border)", marginTop: 3 }}
            >
              + {t("sidebar.newProject")}
            </button>
          </div>
        </div>,
        document.body,
      )}

      {pairMenu && typeof document !== "undefined" && createPortal(
        <div
          onMouseDown={(event) => { if (event.target === event.currentTarget) setPairMenu(null); }}
          style={{ position: "fixed", inset: 0, zIndex: 1990 }}
        >
          <div
            role="menu"
            aria-label={t("pair.menuTitle")}
            style={{
              position: "absolute",
              left: Math.max(8, Math.min(pairMenu.x, window.innerWidth - 252)),
              top: Math.max(8, Math.min(pairMenu.y, window.innerHeight - 340)),
              width: 240,
              maxHeight: 340,
              overflowY: "auto",
              padding: 6,
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: 12,
              boxShadow: "0 12px 32px rgba(0,0,0,0.18)",
            }}
          >
            <div style={{ padding: "4px 6px 6px", fontSize: 11, fontWeight: 600, color: "var(--text-dim)", letterSpacing: "0.04em" }}>
              {t("pair.menuTitle")}
            </div>
            {pairGroups.length === 0 && (
              <div style={{ padding: "2px 6px 6px", fontSize: 11, color: "var(--text-dim)" }}>
                {t("pair.emptyHint")}
              </div>
            )}
            {pairGroups.map((group, index) => {
              const n = index + 1;
              const current = seatInfo(pairGroups, pairMenu.sessionId);
              const inThisGroup = current?.group.id === group.id;
              return (
                <div key={group.id} style={{ display: "flex", alignItems: "center", gap: 5, padding: "4px 6px" }}>
                  <span style={{ width: 52, flexShrink: 0, fontSize: 10.5, color: "var(--text-dim)" }}>
                    {t("pair.group", { n })}
                  </span>
                  <button
                    type="button"
                    onClick={() => assignPair(pairMenu.sessionId, group.id, "master")}
                    className={`pair-seat-button${inThisGroup && current?.seat === "master" ? " active master" : ""}`}
                  >
                    M{n}
                  </button>
                  <button
                    type="button"
                    onClick={() => assignPair(pairMenu.sessionId, group.id, "slave")}
                    className={`pair-seat-button${inThisGroup && current?.seat === "slave" ? " active slave" : ""}`}
                  >
                    S{n}
                  </button>
                  <span style={{ marginLeft: "auto", fontSize: 10, color: "var(--text-dim)", whiteSpace: "nowrap" }}>
                    {group.criticId && group.workerId ? t("pair.paired") : t("pair.incomplete")}
                  </span>
                </div>
              );
            })}
            {pairGroups.length < MAX_PAIR_GROUPS && (
              <div style={{ display: "flex", alignItems: "center", gap: 5, padding: "6px 6px 4px", marginTop: 3, borderTop: "1px solid var(--border)" }}>
                <span style={{ flex: 1, fontSize: 10.5, color: "var(--text-dim)" }}>
                  {t("pair.newGroup", { n: pairGroups.length + 1 })}
                </span>
                <button
                  type="button"
                  onClick={() => assignPair(pairMenu.sessionId, null, "master")}
                  className="pair-seat-button"
                >
                  M{pairGroups.length + 1}
                </button>
                <button
                  type="button"
                  onClick={() => assignPair(pairMenu.sessionId, null, "slave")}
                  className="pair-seat-button"
                >
                  S{pairGroups.length + 1}
                </button>
              </div>
            )}
            {seatInfo(pairGroups, pairMenu.sessionId) && (
              <button
                type="button"
                onClick={() => assignPair(pairMenu.sessionId, null, null)}
                className="move-menu-item"
                style={{ ...moveMenuItem, color: "var(--text-muted)", borderTop: "1px solid var(--border)", marginTop: 4 }}
              >
                {t("pair.clear")}
              </button>
            )}
          </div>
        </div>,
        document.body,
      )}

      {explorerOpen && (selectedCwdProp || selectedCwd) && (
        <div
          className={`sidebar-section-resize-handle${sessionPaneResizer.isResizing ? " is-resizing" : ""}`}
          data-resize-handle="sidebar-sections"
          title={`${t("layout.resizeSidebarSections")}: ${t("layout.resizeHeightHint")}`}
          style={{
            position: "relative",
            zIndex: 20,
            width: "100%",
            height: 12,
            margin: "-6px 0",
            flex: "0 0 12px",
            cursor: "row-resize",
            touchAction: "none",
          }}
          {...sessionPaneResizer.separatorProps}
        />
      )}

      {/* File Explorer section */}
      {(selectedCwdProp || selectedCwd) && (
        <div
          ref={explorerSectionRef}
          style={{
            borderTop: "1px solid var(--border)",
            display: "flex",
            flexDirection: "column",
            flex: explorerOpen ? "1 1 0" : "0 0 auto",
            minHeight: explorerOpen ? EXPLORER_PANE_MIN_HEIGHT : 0,
            overflow: "hidden",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
            <button
              onClick={() => setExplorerOpen((open) => {
                const next = !open;
                saveExplorerOpen(next);
                return next;
              })}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                flex: 1,
                padding: "6px 10px",
                background: "none",
                border: "none",
                color: "var(--text-muted)",
                cursor: "pointer",
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.05em",
                textTransform: "uppercase",
                textAlign: "left",
              }}
            >
              <svg
                width="9" height="9" viewBox="0 0 10 10" fill="none"
                stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                style={{ transform: explorerOpen ? "rotate(90deg)" : "none", transition: "transform 0.15s", flexShrink: 0 }}
              >
                <polyline points="3 2 7 5 3 8" />
              </svg>
              {t("files.explorer")}
            </button>
            <ToolbarIconButton
              onClick={() => { void openInFileManager(); }}
              disabled={fileManagerUnavailable}
              title={fileManagerUnavailable
                ? t(fileManager?.reason === "remote" ? "sidebar.openInExplorerRemoteOnly" : "sidebar.openInExplorerUnsupported")
                : fileManagerLabel}
              color="var(--text-dim)"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 8a2 2 0 0 1 2-2h3.4l1.9 1.9H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
              </svg>
            </ToolbarIconButton>
            {onOpenTerminal && (
              <ToolbarIconButton
                onClick={() => onOpenTerminal(selectedCwd ?? selectedCwdProp!)}
                title={t("terminal.open")}
                color="var(--text-dim)"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
                </svg>
              </ToolbarIconButton>
            )}
            {explorerOpen && (changesCount > 0 || gitScopeActive) && (
              <ToolbarIconButton
                onClick={() => setChangesCollapsed((v) => !v)}
                title={t("sidebar.changedFiles", { count: changesCount })}
                ariaPressed={!changesCollapsed}
                color={changesCollapsed ? "var(--text-dim)" : "var(--accent)"}
                background={changesCollapsed ? "none" : "var(--bg-selected)"}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M3 12h6" />
                  <path d="M15 12h6" />
                </svg>
              </ToolbarIconButton>
            )}
            {explorerOpen && (
              <ToolbarIconButton
                onClick={() => {
                  setFileSearchOpen((open) => !open);
                }}
                title={t("sidebar.searchFiles")}
                ariaPressed={fileSearchOpen}
                color={fileSearchOpen ? "var(--accent)" : "var(--text-dim)"}
                background={fileSearchOpen ? "var(--bg-selected)" : "none"}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
                </svg>
              </ToolbarIconButton>
            )}
            {explorerOpen && (
              <ToolbarIconButton
                onClick={() => fileExplorerRef.current?.openUploadPicker()}
                disabled={explorerUploadBusy}
                title={explorerUploadDir
                  ? t("sidebar.uploadFilesTitleTo", {
                    path: getRelativeFilePath(explorerUploadDir, selectedCwd ?? selectedCwdProp ?? "") || ".",
                  })
                  : t("sidebar.uploadFilesTitle")}
                color="var(--text-dim)"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <path d="m17 8-5-5-5 5" />
                  <path d="M12 3v12" />
                </svg>
              </ToolbarIconButton>
            )}
            <ToolbarIconButton
              onClick={() => {
                if (onExplorerRefresh) onExplorerRefresh();
                else setExplorerKey((k) => k + 1);
                setExplorerRefreshDone(true);
                if (explorerRefreshTimerRef.current) clearTimeout(explorerRefreshTimerRef.current);
                explorerRefreshTimerRef.current = setTimeout(() => setExplorerRefreshDone(false), 2000);
              }}
              title={t("sidebar.refreshExplorer")}
              skipHover={explorerRefreshDone}
              color={explorerRefreshDone ? "#4ade80" : "var(--text-dim)"}
              background={explorerRefreshDone ? "rgba(74,222,128,0.18)" : "none"}
              marginRight={6}
            >
              {explorerRefreshDone ? (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
              )}
            </ToolbarIconButton>
          </div>
          {fileManagerErrorMessage && (
            <div role="alert" style={{ display: "flex", alignItems: "flex-start", gap: 6, padding: "0 10px 6px", fontSize: 10, lineHeight: 1.35, color: "#f87171" }}>
              <span style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>{fileManagerErrorMessage}</span>
              <DismissButton onClick={() => setFileManagerError(null)} title={t("files.dismissError")} />
            </div>
          )}
          {explorerOpen && (
            <div ref={explorerScrollRef} className="scrollbar-subtle" style={{ flex: 1, overflowY: "auto", overflowX: "hidden" }}>
              <FileExplorer
                ref={fileExplorerRef}
                cwd={selectedCwd ?? selectedCwdProp!}
                onOpenFile={onOpenFile ?? (() => {})}
                refreshKey={explorerKey}
                onAtMention={onAtMention}
                onAtMentions={onAtMentions}
                onUploadBusyChange={setExplorerUploadBusy}
                changesCollapsed={changesCollapsed}
                onChangesCountChange={setChangesCount}
                onGitScopeChange={setGitScopeActive}
                fileSearchOpen={fileSearchOpen}
                onFileSearchOpenChange={setFileSearchOpen}
                onUploadDirChange={setExplorerUploadDir}
                selectedTouchKey={explorerTouchKey}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RunningSessionIndicator() {
  const { t } = useI18n();
  return (
    <span
      title={t("sidebar.agentRunning")}
      aria-label={t("sidebar.agentRunning")}
      style={{
        width: 14,
        height: 14,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--accent)",
      }}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className="animate-spin"
        style={{ display: "block" }}
      >
        <path
          d="M21 12a9 9 0 1 1-3.8-7.4"
          stroke="currentColor"
          strokeWidth="2.8"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}

function UnreadSessionIndicator() {
  const { t } = useI18n();
  return (
    <span
      title={t("sidebar.newActivity")}
      aria-label={t("sidebar.newSessionActivity")}
      style={{
        width: 14,
        height: 14,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "#0891b2",
      }}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" style={{ display: "block" }}>
        <circle cx="7" cy="7" r="2.5" fill="currentColor" />
        <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.4" opacity="0.16" className="unread-ping" />
      </svg>
    </span>
  );
}

/**
 * Compact per-project activity badges for the workspace selector dropdown items:
 * a spinning running icon + count and an unread dot + count. Renders nothing
 * when the project has no activity. Counts share the accent / unread colors of
 * the per-session indicators so the two stay visually consistent.
 */
function showProjectActivity(
  activity: { running: number; unread: number } | undefined,
  t: (key: string) => string,
): ReactNode {
  if (!activity || (activity.running === 0 && activity.unread === 0)) return null;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0, marginLeft: 6 }}>
      {activity.running > 0 && (
        <span
          title={t("sidebar.agentRunning")}
          aria-label={`${t("sidebar.agentRunning")} (${activity.running})`}
          style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "var(--accent)", fontSize: 10, fontFamily: "var(--font-mono)" }}
        >
          <svg
            width="10"
            height="10"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
            className="animate-spin"
            style={{ display: "block" }}
          >
            <path d="M21 12a9 9 0 1 1-3.8-7.4" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
          </svg>
          {activity.running}
        </span>
      )}
      {activity.unread > 0 && (
        <span
          title={t("sidebar.newSessionActivity")}
          aria-label={`${t("sidebar.newSessionActivity")} (${activity.unread})`}
          style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "#0891b2", fontSize: 10, fontFamily: "var(--font-mono)" }}
        >
          <span style={{ width: 6, height: 6, borderRadius: "50%", background: "currentColor", display: "inline-block" }} />
          {activity.unread}
        </span>
      )}
    </span>
  );
}

function compactAge(modified: string, fallback: string): string {
  const seconds = Math.floor((Date.now() - Date.parse(modified)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return fallback;
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function SessionItem({
  session,
  isSelected,
  isRunning,
  isUnread,
  isPinned = false,
  pairSeat = null,
  pairLabel = null,
  variant = "default",
  nested = false,
  onPairClick,
  onTogglePin,
  onMoveClick,
  onDragStart,
  onClick,
  onSessionMention,
  onRenamed,
  onDeleted,
  onDeleteFailed,
  onDeleteSettled,
  depth = 0,
  hasChildren = false,
  collapsed = false,
  onToggleCollapse,
}: {
  session: SessionInfo;
  isSelected: boolean;
  isRunning?: boolean;
  isUnread?: boolean;
  isPinned?: boolean;
  pairSeat?: "master" | "slave" | null;
  pairLabel?: string | null;
  variant?: "default" | "tree";
  nested?: boolean;
  onPairClick?: (event: React.MouseEvent) => void;
  onTogglePin?: () => void;
  onMoveClick?: (event: React.MouseEvent) => void;
  onDragStart?: (event: React.DragEvent<HTMLDivElement>) => void;
  onClick: () => void;
  onSessionMention?: Props["onSessionMention"];
  onRenamed?: () => void;
  onDeleted?: (id: string) => void;
  onDeleteFailed?: (id: string) => void;
  onDeleteSettled?: (id: string) => void;
  depth?: number;
  hasChildren?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}) {
  const { locale, t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // Select the whole name once the rename input is mounted (startRename's
  // immediate setTimeout can fire before the input exists).
  useEffect(() => {
    if (renaming) {
      const id = requestAnimationFrame(() => inputRef.current?.select());
      return () => cancelAnimationFrame(id);
    }
  }, [renaming]);

  // A stored first message may be an SDK-expanded <skill> block; collapse it
  // back to the compact /skill:name args command the user typed before using
  // it as the auto-name fallback, mirroring MessageView's rendering.
  const displayFirstMessage = skillExpansionToCommand(session.firstMessage) ?? session.firstMessage;
  const title = session.name || displayFirstMessage.slice(0, 50) || session.id.slice(0, 12);
  const isTree = variant === "tree";
  const actionSize = isTree ? 22 : 32;

  const startRename = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    if (session.transient) return;
    setRenameValue(session.name || displayFirstMessage.slice(0, 50) || session.id.slice(0, 12));
    setRenaming(true);
  }, [session.name, session.transient, displayFirstMessage, session.id]);

  const commitRename = useCallback(async () => {
    const name = renameValue.trim();
    setRenaming(false);
    // No-op when unchanged: the fallback title (first message / id) isn't a
    // real stored name, so don't persist it as one. (The rename input seeds
    // from the same collapsed displayFirstMessage, so an untouched rename of
    // a skill-invoked session stays a no-op instead of persisting raw XML.)
    if (renameValue === title || name === (session.name ?? "")) return;
    try {
      await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      onRenamed?.();
    } catch {
      // ignore
    }
  }, [renameValue, session.id, session.name, onRenamed, title]);

  const performDelete = useCallback(() => {
    if (session.transient) return;
    setConfirmDelete(false);
    setDeleting(true);
    onDeleted?.(session.id);
    void fetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" })
      .then((res) => {
        if (!res.ok) {
          setDeleting(false);
          onDeleteFailed?.(session.id);
          return;
        }
        onDeleteSettled?.(session.id);
      })
      .catch(() => {
        setDeleting(false);
        onDeleteFailed?.(session.id);
      });
  }, [session.id, session.transient, onDeleted, onDeleteFailed, onDeleteSettled]);

  const handleDeleteClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    if (e.shiftKey) {
      void performDelete();
    } else {
      setConfirmDelete(true);
    }
  }, [performDelete]);

  const handleDeleteConfirm = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    void performDelete();
  }, [performDelete]);

  const handleDeleteCancel = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setConfirmDelete(false);
  }, []);

  const handleContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const handled = dispatchSessionRowContextMenu({
      id: session.id,
      path: session.path,
      cwd: session.cwd,
      name: session.name,
      clientX: e.clientX,
      clientY: e.clientY,
      refresh: () => { onRenamed?.(); },
    });
    if (!handled) return;
    e.preventDefault();
    e.stopPropagation();
  }, [onRenamed, session.cwd, session.id, session.name, session.path]);

  // Fixed-height outer wrapper — content swaps in place so the list never reflows
  return (
    <div
      onClick={confirmDelete || renaming ? undefined : onClick}
      onContextMenu={confirmDelete || renaming ? undefined : handleContextMenu}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => { setHovered(false); }}
      draggable={!confirmDelete && !renaming && Boolean(onDragStart)}
      onDragStart={(event) => onDragStart?.(event)}
      style={{
        container: isTree ? "session-row / inline-size" : undefined,
        height: variant === "tree" ? PROJECT_SESSION_ROW_HEIGHT : SESSION_LIST_ITEM_HEIGHT,
        margin: variant === "tree" ? "0 6px" : undefined,
        borderRadius: variant === "tree" ? 8 : 0,
        display: "flex",
        alignItems: "center",
        paddingLeft: variant === "tree" ? (nested ? 24 : 8) + depth * 12 : depth > 0 ? depth * 12 + 14 : 14,
        paddingRight: variant === "tree" ? 5 : 8,
        cursor: confirmDelete || renaming ? "default" : "pointer",
        background: confirmDelete
          ? "rgba(239,68,68,0.06)"
          : isSelected ? "var(--bg-selected)" : hovered ? "var(--bg-hover)" : "transparent",
        borderLeft: variant === "tree"
          ? "none"
          : confirmDelete
            ? "2px solid #ef4444"
            : isSelected ? "2px solid var(--accent)" : "2px solid transparent",
        transition: "background 0.1s",
        opacity: deleting ? 0.5 : 1,
        gap: variant === "tree" ? 5 : 6,
        overflow: "hidden",
      }}
    >
      {confirmDelete ? (
        /* ── Delete confirmation: same height, two flat buttons ── */
        <>
          <div style={{ flex: 1, minWidth: 0, fontSize: 12, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {t("sidebar.deleteSession", { title: title.slice(0, 22) + (title.length > 22 ? "…" : "") })}
          </div>
          <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
            <button
              onClick={handleDeleteConfirm}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center", gap: 4,
                height: 30, padding: "0 11px",
                background: "#ef4444", border: "none",
                borderRadius: 6, color: "#fff",
                cursor: "pointer", fontSize: 12, fontWeight: 600,
                whiteSpace: "nowrap",
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="3 6 5 6 21 6" />
                <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                <path d="M10 11v6M14 11v6" />
                <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
              </svg>
              {t("sidebar.delete")}
            </button>
            <button
              onClick={handleDeleteCancel}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                height: 30, padding: "0 11px",
                background: "var(--bg)", border: "1px solid var(--border)",
                borderRadius: 6, color: "var(--text-muted)",
                cursor: "pointer", fontSize: 12, fontWeight: 500,
                whiteSpace: "nowrap",
              }}
            >
              {t("sidebar.cancel")}
            </button>
          </div>
        </>
      ) : renaming ? (
        /* ── Rename: input fills the same row ── */
        <input
          ref={inputRef}
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") setRenaming(false);
          }}
          autoFocus
          style={{
            flex: 1,
            fontSize: 12,
            padding: "5px 8px",
            border: "1px solid var(--accent)",
            borderRadius: 5,
            outline: "none",
            background: "var(--bg)",
            color: "var(--text)",
            height: 30,
          }}
        />
      ) : (
        /* ── Normal view ── */
        <>
          {/* Subagent indicator for child sessions */}
          {depth > 0 && (
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <rect x="5" y="7" width="14" height="11" rx="2" />
              <path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4" />
            </svg>
          )}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                minWidth: 0,
                fontSize: isTree ? 12.5 : 12,
                fontWeight: isSelected && !isTree ? 500 : isTree && isSelected ? 600 : 400,
                lineHeight: 1.4,
                color: "var(--text)",
              }}
              title={title}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                {isPinned ? "📌 " : ""}{title}
              </span>
            </div>
            {!isTree && (
            <div style={{ marginTop: 2, display: "flex", alignItems: "center", gap: 8, color: "var(--text-dim)", fontSize: 11, minWidth: 0 }}>
              {isRunning ? (
                <RunningSessionIndicator />
              ) : isUnread ? (
                <UnreadSessionIndicator />
              ) : (
                <span title={formatAbsoluteTime(session.modified, locale)}>{formatRelativeTime(session.modified, locale)}</span>
              )}
              <span>
                {session.detailsPending ? "…" : t("sidebar.messagesCount", { count: session.messageCount })}
              </span>
              {session.isWorktree && session.branch && (
                <span
                  title={`Worktree: ${session.cwd}`}
                  style={{ display: "flex", alignItems: "center", gap: 3, color: "var(--accent)", minWidth: 0, overflow: "hidden" }}
                >
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                    <line x1="6" y1="3" x2="6" y2="15" />
                    <circle cx="18" cy="6" r="3" />
                    <circle cx="6" cy="18" r="3" />
                    <path d="M18 9a9 9 0 0 1-9 9" />
                  </svg>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{session.branch}</span>
                </span>
              )}
            </div>
            )}
          </div>

          {isTree && (
            <span style={{ flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 10.5, fontVariantNumeric: "tabular-nums" }}>
              {isRunning ? <RunningSessionIndicator /> : isUnread ? <UnreadSessionIndicator /> : null}
              {(!hovered || session.transient) && (
                <>
                  <span className="session-row-count" title={session.detailsPending ? undefined : t("sidebar.messagesCount", { count: session.messageCount })}>
                    {session.detailsPending ? "…" : <>{session.messageCount >= 1000 ? `${(session.messageCount / 1000).toFixed(1)}k` : session.messageCount}<span className="session-msg-unit"> msg</span></>}
                  </span>
                  <span title={formatAbsoluteTime(session.modified, locale)}>{compactAge(session.modified, formatRelativeTime(session.modified, locale))}</span>
                </>
              )}
            </span>
          )}

          {onSessionMention && !session.transient && (
            <button
              type="button"
              title={locale.startsWith("zh") ? "引用会话到聊天框" : "Mention session in chat"}
              aria-label={`@ ${title}`}
              onClick={(event) => {
                event.stopPropagation();
                onSessionMention(session.id, title);
              }}
              style={{
                display: "inline-flex", alignItems: "center", justifyContent: "center",
                width: 22, height: 22, padding: 0, flexShrink: 0,
                background: "none", border: "none", cursor: "pointer",
                color: hovered ? "var(--accent)" : "var(--text-dim)",
              }}
            >
              <AtSign size={14} aria-hidden="true" />
            </button>
          )}

          {/* Collapse toggle — always visible when has children */}
          {hasChildren && (
            <button
              onClick={(e) => { e.stopPropagation(); onToggleCollapse?.(); }}
              title={t(collapsed ? "sidebar.expandSubagents" : "sidebar.collapseSubagents")}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                width: 20, height: 20, padding: 0, flexShrink: 0,
                background: "none", border: "none",
                color: "var(--text-dim)", cursor: "pointer",
                transform: collapsed ? "rotate(-90deg)" : "none",
                transition: "transform 0.15s",
              }}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="2 3.5 5 6.5 8 3.5" />
              </svg>
            </button>
          )}

          {(pairSeat || (hovered && !session.transient)) && onPairClick ? (
            <button
              onClick={(event) => {
                event.stopPropagation();
                onPairClick(event);
              }}
              title={pairSeat && pairLabel
                ? t("pair.seatLabel", { label: pairLabel })
                : t("pair.roleEmpty")}
              aria-label={pairSeat && pairLabel
                ? t("pair.seatLabel", { label: pairLabel })
                : t("pair.roleEmpty")}
              className={`pair-badge${pairSeat ? ` is-${pairSeat}` : ""}`}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                minWidth: pairLabel ? 28 : 24, height: 22, padding: "0 5px", flexShrink: 0,
                background: pairSeat
                  ? `color-mix(in srgb, ${pairSeat === "master" ? "var(--accent)" : "var(--success, #3d9a6a)"} 14%, transparent)`
                  : "transparent",
                border: pairSeat ? "1px solid transparent" : "1px solid var(--border)",
                borderRadius: 6,
                color: pairSeat
                  ? (pairSeat === "master" ? "var(--accent)" : "var(--success, #3d9a6a)")
                  : "var(--text-muted)",
                cursor: "pointer", fontSize: 10, fontWeight: 700, letterSpacing: "0.02em",
                fontFamily: "var(--font-mono)",
              }}
            >
              {pairLabel ?? "MS"}
            </button>
          ) : null}

          {/* Action buttons — shown on hover */}
          {hovered && !session.transient && (
            <div style={{ display: "flex", gap: isTree ? 1 : 4, flexShrink: 0 }}>
              {onMoveClick ? (
                <button
                  onClick={(event) => {
                    event.stopPropagation();
                    onMoveClick(event);
                  }}
                  title={t("sidebar.moveToProject")}
                  aria-label={t("sidebar.moveToProject")}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center",
                    width: actionSize, height: actionSize, padding: 0,
                    background: isTree ? "transparent" : "var(--bg-hover)",
                    border: isTree ? "none" : "1px solid var(--border)",
                    borderRadius: isTree ? 5 : 7,
                    color: "var(--text-muted)", cursor: "pointer", flexShrink: 0,
                  }}
                >
                  <svg width={isTree ? 12 : 14} height={isTree ? 12 : 14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
                    <path d="M12 10v5M9.5 12.5h5" />
                  </svg>
                </button>
              ) : null}
              {onTogglePin ? (
                <button
                  onClick={(event) => {
                    event.stopPropagation();
                    onTogglePin();
                  }}
                  title={isPinned ? t("sidebar.unpin") : t("sidebar.pin")}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center",
                    width: actionSize, height: actionSize, padding: 0,
                    background: isTree ? "transparent" : "var(--bg-hover)",
                    border: isTree ? "none" : "1px solid var(--border)",
                    borderRadius: isTree ? 5 : 7,
                    color: isPinned ? "var(--accent)" : "var(--text-muted)",
                    cursor: "pointer", flexShrink: 0,
                  }}
                >
                  <svg width={isTree ? 12 : 14} height={isTree ? 12 : 14} viewBox="0 0 24 24" fill={isPinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M16 3l5 5-5 1-4 8-2-2-5 5 5-5-2-2 8-4 1-5z" />
                  </svg>
                </button>
              ) : null}
              <button
                onClick={startRename}
                title={t("sidebar.rename")}
                className={isTree ? "project-action-btn" : undefined}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: actionSize, height: actionSize, padding: 0,
                  background: isTree ? "transparent" : "var(--bg-hover)",
                  border: isTree ? "none" : "1px solid var(--border)",
                  borderRadius: isTree ? 5 : 7, color: "var(--text-muted)",
                  cursor: "pointer", flexShrink: 0,
                  transition: "background 0.12s, color 0.12s, border-color 0.12s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = isTree ? "var(--bg-hover)" : "var(--bg-selected)";
                  e.currentTarget.style.color = "var(--accent)";
                  if (!isTree) e.currentTarget.style.borderColor = "rgba(37,99,235,0.35)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = isTree ? "transparent" : "var(--bg-hover)";
                  e.currentTarget.style.color = "var(--text-muted)";
                  if (!isTree) e.currentTarget.style.borderColor = "var(--border)";
                }}
              >
                <svg width={isTree ? 12 : 14} height={isTree ? 12 : 14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
                </svg>
              </button>
              <button
                onClick={handleDeleteClick}
                title={t("sidebar.deleteWithShiftClick")}
                className={isTree ? "project-action-btn" : undefined}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: actionSize, height: actionSize, padding: 0,
                  background: isTree ? "transparent" : "var(--bg-hover)",
                  border: isTree ? "none" : "1px solid var(--border)",
                  borderRadius: isTree ? 5 : 7, color: "var(--text-muted)",
                  cursor: "pointer", flexShrink: 0,
                  transition: "background 0.12s, color 0.12s, border-color 0.12s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = isTree ? "rgba(239,68,68,0.10)" : "rgba(239,68,68,0.08)";
                  e.currentTarget.style.color = "#ef4444";
                  if (!isTree) e.currentTarget.style.borderColor = "rgba(239,68,68,0.35)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = isTree ? "transparent" : "var(--bg-hover)";
                  e.currentTarget.style.color = "var(--text-muted)";
                  if (!isTree) e.currentTarget.style.borderColor = "var(--border)";
                }}
              >
                <svg width={isTree ? 12 : 14} height={isTree ? 12 : 14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="3 6 5 6 21 6" />
                  <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                  <path d="M10 11v6M14 11v6" />
                  <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                </svg>
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
