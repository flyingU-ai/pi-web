/**
 * Forward-only metadata scan of one session jsonl.
 *
 * A session file is append-only. `SessionManager._persist()` appends one line per
 * entry, and compaction *adds* a `compaction` entry — it never truncates history,
 * so `firstKeptEntryId` bounds the model context, not the file. The sidebar
 * counters therefore only ever grow: messages get appended, and the newest
 * `session_info` name is simply the last one in the file.
 *
 * That is what makes this resumable: remember the byte offset already folded in,
 * and the next pass parses only what grew. The first pass on a file costs one
 * full read; every later pass costs its new bytes (~1 ms for a single append),
 * which is strictly cheaper than the whole-file re-parse this replaced.
 *
 * The scan is byte-oriented on purpose. `readline` plus `JSON.parse` per line is
 * ~480 ms for an 80 MB transcript while a 4 MB chunked byte scan is ~75 ms for
 * the same lines, and the per-line parse is the difference. Line type is decided
 * by comparing the first bytes; only `session_info` and `message` lines are
 * decoded.
 *
 * There is deliberately no "too big, use the header only" threshold. A header
 * carries no name and no first message, so such a row would silently display an
 * id prefix forever — the exact bug this module exists to remove. A giant file
 * is read once and then never again.
 */

import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const LF = 0x0a;
/** Longest header line we are willing to search for the session header. */
const HEADER_MAX_BYTES = 64 * 1024;
/** Chunk size: read windows are cached, and this bounds peak memory. */
const CHUNK_BYTES = 4 * 1024 * 1024;

const MESSAGE_PREFIX = Buffer.from('{"type":"message"');
const SESSION_INFO_PREFIX = Buffer.from('{"type":"session_info"');
/** Fallback probe for an object that serializes its keys in another order. */
const TYPE_PROBE_BYTES = 96;

export type RawEntry = Record<string, unknown>;

/**
 * Everything the sidebar derives from the transcript, kept as running counters so
 * a pass over new bytes can extend them without re-reading the file.
 */
export interface JsonlScanState {
	/** Bytes folded in so far; always lands immediately after a newline. */
	bytes: number;
	messages: number;
	/** ms epoch of the newest user/assistant message; 0 when there is none. */
	activityMs: number;
	/** First user message that carries text, raw (no display placeholder). */
	first: string;
	/** Newest `session_info` name; absent when never set or explicitly cleared. */
	name?: string;
}

/** What a previous pass left behind, offered to the next one. */
export interface JsonlResumePoint {
	id: string;
	/** Hash of the header line: a rewrite (reparent) must force a cold scan. */
	headerHash: string;
	state: JsonlScanState;
}

export interface JsonlScan {
	id: string;
	cwd: string;
	/** ms epoch from the header, 0 when unparsable. */
	createdMs: number;
	parentSessionPath?: string;
	headerHash: string;
	/** File size this pass read up to. */
	size: number;
	/** File mtime when the pass finished. */
	mtimeMs: number;
	/** Highest offset reached, including a trailing partial line. */
	reached: number;
	state: JsonlScanState;
}

function isRecord(value: unknown): value is RawEntry {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseObject(buf: Buffer, from: number, to: number): RawEntry | null {
	if (to <= from) return null;
	try {
		const value: unknown = JSON.parse(buf.toString("utf8", from, to));
		return isRecord(value) ? value : null;
	} catch {
		return null;
	}
}

/** First user message text, mirroring the SDK's `buildSessionInfo()`. */
function extractTextContent(message: RawEntry): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: string; text: string } =>
				!!block
				&& typeof block === "object"
				&& (block as RawEntry).type === "text"
				&& typeof (block as RawEntry).text === "string",
		)
		.map((block) => block.text)
		.join(" ");
}

/**
 * Activity timestamp of a message entry, with the SDK's precedence: a numeric
 * `message.timestamp` wins, otherwise the entry's ISO timestamp.
 */
function activityTimeOf(entry: RawEntry): number | undefined {
	const message = entry.message;
	if (!isRecord(message)) return undefined;
	if (typeof message.role !== "string" || !("content" in message)) return undefined;
	if (message.role !== "user" && message.role !== "assistant") return undefined;
	if (typeof message.timestamp === "number") return message.timestamp;
	const parsed = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
	return Number.isNaN(parsed) ? undefined : parsed;
}

function hasPrefix(buf: Buffer, from: number, to: number, prefix: Buffer): boolean {
	return to - from >= prefix.length && buf.compare(prefix, 0, prefix.length, from, from + prefix.length) === 0;
}

type LineKind = "message" | "session_info" | "other";

function lineKind(buf: Buffer, from: number, to: number): LineKind {
	// Every entry is `JSON.stringify(...)`, so `{"type":"..."` is the first byte
	// pattern; anything else (blank padding, a torn line) is not worth parsing.
	if (buf[from] !== 0x7b) return "other";
	if (hasPrefix(buf, from, to, MESSAGE_PREFIX)) return "message";
	if (hasPrefix(buf, from, to, SESSION_INFO_PREFIX)) return "session_info";
	const probe = buf.toString("latin1", from, Math.min(to, from + TYPE_PROBE_BYTES));
	if (probe.includes('"type":"message"')) return "message";
	if (probe.includes('"type":"session_info"')) return "session_info";
	return "other";
}

function consumeLine(buf: Buffer, from: number, to: number, state: JsonlScanState): void {
	const kind = lineKind(buf, from, to);
	if (kind === "other") return;
	const entry = parseObject(buf, from, to);
	if (!entry) return;

	if (kind === "message") {
		state.messages += 1;
		const activity = activityTimeOf(entry);
		if (activity !== undefined && activity > state.activityMs) state.activityMs = activity;
		if (state.first) return;
		const message = entry.message;
		if (!isRecord(message) || message.role !== "user") return;
		const text = extractTextContent(message);
		if (text) state.first = text;
		return;
	}

	// A session_info entry either names the session or clears it (blank name).
	const name = typeof entry.name === "string" ? entry.name.replace(/[\r\n]+/g, " ").trim() : "";
	if (name) state.name = name;
	else delete state.name;
}

interface HeaderRead {
	entry: RawEntry;
	/** Offset just after the header line. */
	end: number;
	hash: string;
}

/**
 * Locate the session header. Unparsable leading lines are skipped (a torn first
 * line must not hide the session); the first parsable line must be the header,
 * which is what the SDK's catalogue assumes too.
 */
function readHeader(fd: number, size: number): HeaderRead | null {
	const limit = Math.min(size, HEADER_MAX_BYTES);
	if (limit <= 0) return null;
	const buf = Buffer.allocUnsafe(limit);
	const read = readSync(fd, buf, 0, limit, 0);
	if (read <= 0) return null;
	const window = buf.subarray(0, read);
	let from = 0;
	for (;;) {
		const nl = window.indexOf(LF, from);
		const to = nl < 0 ? read : nl;
		const entry = parseObject(window, from, to);
		if (entry) {
			if (entry.type !== "session" || typeof entry.id !== "string") return null;
			return {
				entry,
				end: nl < 0 ? read : nl + 1,
				hash: createHash("sha1").update(window.subarray(from, to)).digest("hex").slice(0, 16),
			};
		}
		if (nl < 0) return null;
		from = nl + 1;
	}
}

/**
 * Resume only when it is provably safe: the file grew, the header is byte-identical,
 * and the stored offset is a line boundary inside the file. Anything else (a
 * `rewriteJsonlFirstLine()` reparent shifts every later byte, a whole-file rewrite
 * can keep the size, a truncated file) rescans from zero.
 */
function canResume(resume: JsonlResumePoint | null | undefined, header: HeaderRead, size: number): boolean {
	if (!resume) return false;
	if (resume.id !== header.entry.id || resume.headerHash !== header.hash) return false;
	const { bytes } = resume.state;
	if (!Number.isSafeInteger(bytes) || bytes <= header.end || bytes >= size) return false;
	return true;
}

export function scanSessionJsonl(
	filePath: string,
	resume?: JsonlResumePoint | null,
): JsonlScan | null {
	const fd = openSync(filePath, "r");
	try {
		const stat = fstatSync(fd);
		const size = stat.size;
		if (size <= 0) return null;
		const header = readHeader(fd, size);
		if (!header) return null;

		const state: JsonlScanState = canResume(resume, header, size)
			? { ...(resume as JsonlResumePoint).state }
			: { bytes: header.end, messages: 0, activityMs: 0, first: "" };

		// `pending` holds the bytes of a line that is longer than one read; its
		// first byte sits at the absolute offset `state.bytes`. Reads grow with it
		// (4 MB, 8 MB, 16 MB...) so a single multi-megabyte tool result costs a
		// geometric rather than quadratic number of copies.
		let pending: Buffer = Buffer.alloc(0);
		for (;;) {
			const next = state.bytes + pending.length;
			if (next >= size) break;
			const want = Math.min(Math.max(CHUNK_BYTES, pending.length), size - next);
			const chunk = Buffer.allocUnsafe(want);
			const read = readSync(fd, chunk, 0, want, next);
			if (read <= 0) break;
			const data = pending.length ? Buffer.concat([pending, chunk.subarray(0, read)]) : chunk.subarray(0, read);
			let consumed = 0;
			for (;;) {
				const nl = data.indexOf(LF, consumed);
				if (nl < 0) break;
				consumeLine(data, consumed, nl, state);
				consumed = nl + 1;
			}
			state.bytes += consumed;
			pending = consumed < data.length ? Buffer.from(data.subarray(consumed)) : Buffer.alloc(0);
		}

		const headerTime = typeof header.entry.timestamp === "string"
			? Date.parse(header.entry.timestamp)
			: Number.NaN;

		return {
			id: header.entry.id as string,
			cwd: typeof header.entry.cwd === "string" ? header.entry.cwd : "",
			createdMs: Number.isNaN(headerTime) ? 0 : headerTime,
			...(typeof header.entry.parentSession === "string"
				? { parentSessionPath: header.entry.parentSession }
				: {}),
			headerHash: header.hash,
			size,
			mtimeMs: stat.mtimeMs,
			reached: state.bytes + pending.length,
			state,
		};
	} finally {
		closeSync(fd);
	}
}
