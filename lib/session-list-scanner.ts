// Cache session-list metadata without building the SDK's unused allMessagesText.
// Normal listings parse only the bytes a session grew by; summary listings reuse
// whatever the index already holds and fall back to header/stat metadata for the
// files that changed, which a later normal listing hydrates.
//
// Big files are ordinary files here. There used to be a "over 20 MB, header only"
// short-circuit, which could not read a name (it lives at the end of the file) and
// cached that nameless row, so every large session showed an id prefix forever.
// The resumable scan in `session-jsonl-scan.ts` removed the need for it.
// ponytail: size/mtime fingerprints miss same-size edits with restored mtime;
// the header hash catches the rewrites this app performs, not arbitrary ones.
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { scanSessionJsonl, type JsonlResumePoint, type JsonlScan } from "./session-jsonl-scan";

export interface ScannedSessionInfo {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	parentSessionPath?: string;
	/** True when only header/stat metadata was available for this listing. */
	detailsPending?: boolean;
}

interface Fingerprint {
	size: number;
	mtimeMs: number;
}

const SUMMARY_HEADER_MAX_BYTES = 64 * 1024;

interface IndexEntry {
	fp: Fingerprint;
	info: ScannedSessionInfo;
	/**
	 * Running counters for a scan that reached EOF, so the next pass can parse
	 * only the bytes the file grew by. Absent means "no trustworthy offsets":
	 * the file is rescanned from zero.
	 */
	scan?: PersistedScan;
}

interface PersistedScan {
	bytes: number;
	messages: number;
	activityMs: number;
	first: string;
	headerHash: string;
}

type RawEntry = Record<string, unknown>;

function isRecord(value: unknown): value is RawEntry {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

const INDEX_FORMAT_VERSION = 1;

declare global {
	var __piWebScanIndex: Map<string, IndexEntry> | undefined;
	var __piWebScanIndexLoaded: boolean | undefined;
	var __piWebScanIndexSaveQueued: boolean | undefined;
	var __piWebScanIndexByDir: Map<string, Map<string, IndexEntry>> | undefined;
	var __piWebScanIndexLoadedDirs: Set<string> | undefined;
	var __piWebScanIndexSaveQueuedDirs: Set<string> | undefined;
}

function parseLine(line: string): RawEntry | null {
	if (!line.trim()) return null;
	try {
		const entry = JSON.parse(line) as RawEntry;
		return entry && typeof entry === "object" ? entry : null;
	} catch {
		return null;
	}
}

/** Read only the first physical line needed to identify a session file. */
function readSessionHeaderSummary(filePath: string): RawEntry | null {
	const fd = openSync(filePath, "r");
	try {
		const buffer = Buffer.allocUnsafe(SUMMARY_HEADER_MAX_BYTES);
		const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
		if (bytesRead <= 0) return null;
		const source = buffer.subarray(0, bytesRead).toString("utf8");
		for (const line of source.split("\n")) {
			const entry = parseLine(line.replace(/\r$/, ""));
			if (!entry) continue;
			return entry.type === "session" ? entry : null;
		}
		return null;
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

function hasMatchingFingerprint(
	cached: IndexEntry | undefined,
	fingerprint: Fingerprint,
): cached is IndexEntry {
	return Boolean(
		cached
		&& cached.fp.size === fingerprint.size
		&& cached.fp.mtimeMs === fingerprint.mtimeMs,
	);
}

/** Build a session row from the header alone, without parsing the transcript. */
function deferredSessionInfo(
	filePath: string,
	fingerprint: Fingerprint,
): ScannedSessionInfo | null {
	const header = readSessionHeaderSummary(filePath);
	if (
		!header
		|| typeof header.id !== "string"
		|| typeof header.cwd !== "string"
		|| typeof header.timestamp !== "string"
	) return null;

	const created = new Date(header.timestamp);
	if (!Number.isFinite(created.getTime())) return null;

	return {
		path: filePath,
		id: header.id,
		cwd: header.cwd,
		created,
		modified: new Date(fingerprint.mtimeMs),
		messageCount: 0,
		firstMessage: "",
		...(typeof header.parentSession === "string" ? { parentSessionPath: header.parentSession } : {}),
		detailsPending: true,
	};
}

/**
 * A summary of a file that grew must not blank a name/firstMessage the index
 * already learned. Generate-title and live appends change size/mtime of every
 * running jsonl; overlaying the cache keeps sibling rows stable until a later
 * full listing hydrates the one file that actually changed.
 */
function deferredSessionInfoKeepingCache(
	filePath: string,
	fingerprint: Fingerprint,
	cached: IndexEntry | undefined,
): ScannedSessionInfo | null {
	const summary = deferredSessionInfo(filePath, fingerprint);
	if (!summary) return cached?.info ?? null;
	if (!cached) return summary;
	return {
		...summary,
		name: summary.name ?? cached.info.name,
		firstMessage: summary.firstMessage || cached.info.firstMessage,
		messageCount: summary.messageCount || cached.info.messageCount,
		detailsPending: true,
	};
}

/**
 * Fold a jsonl scan into the row shape the sidebar renders, with the SDK's
 * `buildSessionInfo()` precedence for `modified`.
 */
function scannedSessionInfo(
	filePath: string,
	scan: JsonlScan,
	complete: boolean,
): ScannedSessionInfo {
	const { state } = scan;
	const modified = state.activityMs > 0
		? new Date(state.activityMs)
		: scan.createdMs > 0
			? new Date(scan.createdMs)
			: new Date(scan.mtimeMs);
	return {
		path: filePath,
		id: scan.id,
		cwd: scan.cwd,
		name: state.name,
		parentSessionPath: scan.parentSessionPath,
		created: new Date(scan.createdMs),
		modified,
		messageCount: state.messages,
		firstMessage: state.first || "(no messages)",
		...(complete ? {} : { detailsPending: true }),
	};
}

/** Only a pass that reached EOF may be resumed from, and only via its own bookkeeping. */
function resumePointOf(entry: IndexEntry | undefined): JsonlResumePoint | null {
	if (!entry?.scan) return null;
	return {
		id: entry.info.id,
		headerHash: entry.scan.headerHash,
		state: {
			bytes: entry.scan.bytes,
			messages: entry.scan.messages,
			activityMs: entry.scan.activityMs,
			first: entry.scan.first,
			...(entry.info.name ? { name: entry.info.name } : {}),
		},
	};
}

async function enumerateSessionFiles(sessionsDir: string): Promise<string[]> {
	let entries: Dirent[];
	try {
		entries = await readdir(sessionsDir, { withFileTypes: true });
	} catch {
		return [];
	}

	const files: string[] = [];
	for (const entry of entries) {
		// Admin leaf SessionManager.create writes jsonl in the leaf root
		// (`sessions/<admin>/pi/*.jsonl`). Native Pi still uses one encoded-cwd
		// folder. List both; do not recurse into `sessions/<encoded>/`.
		if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			files.push(join(sessionsDir, entry.name));
			continue;
		}
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		const dirPath = join(sessionsDir, entry.name);
		try {
			for (const f of await readdir(dirPath)) {
				if (f.endsWith(".jsonl")) files.push(join(dirPath, f));
			}
		} catch {
			// unreadable project dir: same skip-as-absent semantics as the SDK
		}
	}
	return files;
}

const MAX_CONCURRENT_SCANS = 10;

async function runPool<T>(items: T[], worker: (item: T) => Promise<void>) {
	let next = 0;
	const inFlight = new Set<Promise<void>>();
	while (next < items.length || inFlight.size > 0) {
		while (next < items.length && inFlight.size < MAX_CONCURRENT_SCANS) {
			const item = items[next++];
			const task = worker(item).finally(() => inFlight.delete(task));
			inFlight.add(task);
		}
		if (inFlight.size > 0) await Promise.race(inFlight);
	}
}

function getIndex(sessionsDir = "", isolated = false): Map<string, IndexEntry> {
	if (!isolated) {
		if (!globalThis.__piWebScanIndex) globalThis.__piWebScanIndex = new Map();
		return globalThis.__piWebScanIndex;
	}
	if (!globalThis.__piWebScanIndexByDir) globalThis.__piWebScanIndexByDir = new Map();
	let idx = globalThis.__piWebScanIndexByDir.get(sessionsDir);
	if (!idx) {
		idx = new Map();
		globalThis.__piWebScanIndexByDir.set(sessionsDir, idx);
	}
	return idx;
}

function indexFilePath(sessionsDir = "", isolated = false): string {
	if (!isolated) return join(getAgentDir(), "pi-web-session-index.json");
	return join(sessionsDir, ".pi-web-scan-index.json");
}

function isValidScan(value: RawEntry): value is RawEntry & PersistedScan {
	const { bytes, messages, activityMs, first, headerHash } = value;
	return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0
		&& typeof messages === "number" && Number.isSafeInteger(messages) && messages >= 0
		&& typeof activityMs === "number" && Number.isFinite(activityMs)
		&& typeof first === "string"
		&& typeof headerHash === "string";
}

function loadPersistedIndex(sessionsDir = "", isolated = false): void {
	if (!isolated) {
		if (globalThis.__piWebScanIndexLoaded) return;
		globalThis.__piWebScanIndexLoaded = true;
	} else {
		if (!globalThis.__piWebScanIndexLoadedDirs) globalThis.__piWebScanIndexLoadedDirs = new Set();
		if (globalThis.__piWebScanIndexLoadedDirs.has(sessionsDir)) return;
		globalThis.__piWebScanIndexLoadedDirs.add(sessionsDir);
	}
	const path = indexFilePath(sessionsDir, isolated);
	if (!existsSync(path)) return;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(parsed) || parsed.version !== INDEX_FORMAT_VERSION || !isRecord(parsed.entries)) return;
		const index = getIndex(sessionsDir, isolated);
		for (const [pathKey, entry] of Object.entries(parsed.entries)) {
			if (!isRecord(entry) || !isRecord(entry.fp) || !isRecord(entry.info)) continue;
			const { fp, info } = entry;
			if (
				typeof fp.size !== "number" || !Number.isSafeInteger(fp.size) || fp.size < 0 ||
				typeof fp.mtimeMs !== "number" || !Number.isFinite(fp.mtimeMs) ||
				info.path !== pathKey ||
				typeof info.id !== "string" ||
				typeof info.cwd !== "string" ||
				typeof info.firstMessage !== "string" ||
				(info.name !== undefined && typeof info.name !== "string") ||
				(info.parentSessionPath !== undefined && typeof info.parentSessionPath !== "string") ||
				typeof info.messageCount !== "number" || !Number.isSafeInteger(info.messageCount) || info.messageCount < 0 ||
				typeof info.created !== "string" || typeof info.modified !== "string"
			) continue;
			const created = new Date(info.created);
			const modified = new Date(info.modified);
			if (!Number.isFinite(created.getTime()) || !Number.isFinite(modified.getTime())) continue;
			// A missing/invalid `scan` block is not fatal: the row keeps its
			// details, and the next full listing rescans the file from zero
			// (which is also how a stale pre-upgrade entry heals itself).
			const scan = isRecord(entry.scan) && isValidScan(entry.scan) ? entry.scan : undefined;
			index.set(pathKey, {
				fp: { size: fp.size, mtimeMs: fp.mtimeMs },
				info: {
					path: pathKey,
					id: info.id,
					cwd: info.cwd,
					name: info.name,
					parentSessionPath: info.parentSessionPath,
					firstMessage: info.firstMessage,
					messageCount: info.messageCount,
					created,
					modified,
				},
				...(scan ? { scan } : {}),
			});
		}
	} catch {
		// corrupt index => cold rebuild, never an error surfaced to callers
	}
}

function queueIndexPersist(sessionsDir = "", isolated = false): void {
	if (!isolated) {
		if (globalThis.__piWebScanIndexSaveQueued) return;
		globalThis.__piWebScanIndexSaveQueued = true;
	} else {
		if (!globalThis.__piWebScanIndexSaveQueuedDirs) globalThis.__piWebScanIndexSaveQueuedDirs = new Set();
		if (globalThis.__piWebScanIndexSaveQueuedDirs.has(sessionsDir)) return;
		globalThis.__piWebScanIndexSaveQueuedDirs.add(sessionsDir);
	}
	queueMicrotask(() => {
		if (!isolated) globalThis.__piWebScanIndexSaveQueued = undefined;
		else globalThis.__piWebScanIndexSaveQueuedDirs?.delete(sessionsDir);
		try {
			const entries: Record<string, IndexEntry> = {};
			for (const [pathKey, entry] of getIndex(sessionsDir, isolated)) entries[pathKey] = entry;
			writePrivateFileAtomicSync(
				indexFilePath(sessionsDir, isolated),
				JSON.stringify({ version: INDEX_FORMAT_VERSION, entries }),
			);
		} catch {
			// persistence is best-effort; the in-memory index remains authoritative
		}
	});
}

/**
 * Incremental equivalent of SessionManager.listAll(): rescans only files whose
 * (size, mtimeMs) changed since the last pass. Output ordering matches the SDK
 * catalogue (modified descending).
 */
export async function listSessionsIncremental(
	options: { deferDetails?: boolean; sessionsDir?: string } = {},
): Promise<ScannedSessionInfo[]> {
	const isolated = Boolean(options.sessionsDir);
	const sessionsDir = options.sessionsDir || join(getAgentDir(), "sessions");
	loadPersistedIndex(sessionsDir, isolated);
	const deferDetails = options.deferDetails ?? false;

	const files = await enumerateSessionFiles(sessionsDir);

	const index = getIndex(sessionsDir, isolated);
	const present = new Set(files);
	const stale: string[] = [];
	for (const known of index.keys()) {
		if (!present.has(known)) stale.push(known);
	}
	for (const pathKey of stale) index.delete(pathKey);

	const fingerprints = await Promise.all(
		files.map(async (filePath) => {
			try {
				const s = await stat(filePath);
				return {
					filePath,
					fp: { size: s.size, mtimeMs: s.mtimeMs } as Fingerprint,
				};
			} catch {
				return { filePath, fp: null as Fingerprint | null };
			}
		}),
	);

	const changed: Array<{
		filePath: string;
		resultIndex: number;
		resume: JsonlResumePoint | null;
	}> = [];
	const results: (ScannedSessionInfo | null)[] = new Array(files.length).fill(null);
	const mtimes: number[] = new Array(files.length).fill(Number.NEGATIVE_INFINITY);
	for (const [resultIndex, { filePath, fp }] of fingerprints.entries()) {
		if (!fp) {
			index.delete(filePath);
			continue;
		}
		mtimes[resultIndex] = fp.mtimeMs;
		const cached = index.get(filePath);
		// Details are only reusable when the file is byte-identical to the scan
		// that produced them. A "pending" row never counts as reusable: that is
		// how a nameless summary could survive every later listing.
		const reusable = hasMatchingFingerprint(cached, fp) && cached.info.detailsPending !== true;
		if (reusable && cached.scan) {
			results[resultIndex] = cached.info;
			continue;
		}
		if (deferDetails) {
			// Header and stat only: a later normal listing fills in the transcript
			// details, so a first paint does not wait on parsing every file.
			// Summary rows are never written to the index — a partial row cached
			// by fingerprint outlives the file change that should refresh it.
			const summary = reusable ? cached.info : deferredSessionInfoKeepingCache(filePath, fp, cached);
			if (summary) results[resultIndex] = summary;
			else index.delete(filePath);
			continue;
		}
		changed.push({ filePath, resultIndex, resume: resumePointOf(cached) });
	}

	await runPool(changed, async ({ filePath, resultIndex, resume }) => {
		// The scan itself is synchronous I/O (bounded chunks plus a per-line
		// parse), so yield first: one file's ~0.4 s worst case must not starve
		// the event loop that is also serving this list request's siblings.
		await new Promise((resolve) => setImmediate(resolve));
		let scan: JsonlScan | null = null;
		try {
			scan = scanSessionJsonl(filePath, resume);
		} catch {
			scan = null;
		}
		if (!scan) {
			index.delete(filePath);
			return;
		}
		// The scan stops at the size it opened with, so a concurrent append shows
		// up as a fingerprint mismatch on the next listing and is picked up from
		// `state.bytes` — never by re-reading the whole file.
		const complete = scan.reached >= scan.size;
		results[resultIndex] = scannedSessionInfo(filePath, scan, complete);
		if (!complete) {
			// A pass that never reached EOF is not a cache entry, and the older
			// offsets stay in place so the next pass continues forward from them
			// instead of starting over.
			return;
		}
		index.set(filePath, {
			fp: { size: scan.reached, mtimeMs: scan.mtimeMs },
			info: scannedSessionInfo(filePath, scan, true),
			scan: {
				bytes: scan.state.bytes,
				messages: scan.state.messages,
				activityMs: scan.state.activityMs,
				first: scan.state.first,
				headerHash: scan.headerHash,
			},
		});
	});

	if (changed.length > 0 || stale.length > 0) queueIndexPersist(sessionsDir, isolated);

	// Preserve catalogue order for timestamp ties, independently of cache hits
	// and the order in which concurrent file reads complete. Since pi 0.86 the
	// SDK reads files newest-mtime first (then reverse filename) so resume can
	// show results progressively, and its stable sort keeps that order for
	// sessions with equal activity time.
	return results
		.flatMap((info, resultIndex) => (info ? [{ info, mtimeMs: mtimes[resultIndex] }] : []))
		.sort((a, b) =>
			b.info.modified.getTime() - a.info.modified.getTime()
			|| b.mtimeMs - a.mtimeMs
			|| basename(b.info.path).localeCompare(basename(a.info.path)),
		)
		.map(({ info }) => info);
}

/** Test seam: drop all in-memory index state. */
export function resetSessionScanIndexForTests(): void {
	globalThis.__piWebScanIndex = undefined;
	globalThis.__piWebScanIndexLoaded = undefined;
	globalThis.__piWebScanIndexSaveQueued = undefined;
	globalThis.__piWebScanIndexByDir = undefined;
	globalThis.__piWebScanIndexLoadedDirs = undefined;
	globalThis.__piWebScanIndexSaveQueuedDirs = undefined;
}
