import { createReadStream, statSync } from "node:fs";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { getAllowedFileRoots, isFilePathAllowed } from "@/lib/file-access";
import { getImageMime } from "@/lib/file-types";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  normalizeThumbWidth,
  renderThumbnail,
  type Thumbnail,
} from "@/lib/image-thumb";
import {
  deleteSessionMedia,
  resolveSnapshotPath,
  snapshotSessionImage,
  thumbCacheRoot,
  type SnapshotResult,
} from "@/lib/session-media";
import { isFilePathReferencedBySession } from "@/lib/session-file-references";
import { adminFromRequest, resolveCurrentAdminAsync } from "@/lib/web-admin-scope";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
// A snapshot never changes for a given path: the copy is keyed by source path and
// replaced only when that source changes size.
const IMMUTABLE = { "Cache-Control": "private, max-age=31536000, immutable" };

async function callerAdmin(request: Request): Promise<string> {
  return (await resolveCurrentAdminAsync()) || adminFromRequest(request);
}

/**
 * Copy one image a transcript points at into this admin's media folder.
 *
 * The side effect is why this is a POST: a rendered `<img>` that cannot be
 * fetched retries through here once, then points at the durable copy. That is
 * what keeps a conclusion's figures after the agent's scratch directory is
 * cleaned up.
 */
export async function POST(request: Request) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403, headers: NO_STORE });
  }
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "json_required" }, { status: 415, headers: NO_STORE });
  }
  const admin = await callerAdmin(request);
  if (!admin) {
    return NextResponse.json({ error: "admin required" }, { status: 401, headers: NO_STORE });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "bad_json" }, { status: 400, headers: NO_STORE });
  }
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const target = typeof record.path === "string" ? record.path.trim() : "";
  const sessionId = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
  if (!target || target.length > 4096) {
    return NextResponse.json({ error: "bad_path" }, { status: 400, headers: NO_STORE });
  }

  // Either already inside a browsable root, or named by this session's own
  // transcript (the same authorization `/api/files` grants a chat link).
  const allowedRoots = await getAllowedFileRoots(admin);
  const allowed = isFilePathAllowed(target, allowedRoots)
    || await isFilePathReferencedBySession(target, sessionId || null);
  if (!allowed) {
    return NextResponse.json({ error: "Access denied" }, { status: 403, headers: NO_STORE });
  }

  const result = snapshotSessionImage(target, sessionId || null, admin);
  if (!result.ok) {
    return NextResponse.json(
      { error: result.reason },
      { status: snapshotStatus(result), headers: NO_STORE },
    );
  }
  return NextResponse.json(
    {
      ok: true,
      path: result.path,
      url: snapshotUrl(result.path),
      bytes: result.bytes,
      deduped: result.deduped,
    },
    { headers: NO_STORE },
  );
}

/**
 * Serve a snapshot, at a requested width when it can be resized.
 *
 * Deliberately not `/api/files`: the copy lives beside the session store, which
 * is not a browsable file root, and the only thing this route may read is a path
 * inside the caller's own media folder.
 */
export async function GET(request: Request) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403, headers: NO_STORE });
  }
  const admin = await callerAdmin(request);
  if (!admin) {
    return NextResponse.json({ error: "admin required" }, { status: 401, headers: NO_STORE });
  }
  // Plain `Request.url` rather than `nextUrl`: this handler is exercised directly
  // by the unit tests, which pass a web `Request`.
  const params = new URL(request.url).searchParams;
  const filePath = resolveSnapshotPath(admin, params.get("path") || "");
  if (!filePath) {
    return NextResponse.json({ error: "Access denied" }, { status: 403, headers: NO_STORE });
  }
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  }
  if (!stat.isFile()) {
    return NextResponse.json({ error: "Not a file" }, { status: 400, headers: NO_STORE });
  }

  const thumbnail = params.has("w")
    ? await renderThumbnail(filePath, normalizeThumbWidth(params.get("w")), thumbCacheRoot(admin))
    : null;
  if (thumbnail) return thumbnailResponse(thumbnail);

  const mime = getImageMime(filePath) || "application/octet-stream";
  return new Response(Readable.toWeb(createReadStream(filePath)) as ReadableStream, {
    headers: {
      ...IMMUTABLE,
      "Content-Type": mime,
      "Content-Length": String(stat.size),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** `DELETE ?sessionId=` drops one session's figures (used when a session goes). */
export async function DELETE(request: Request) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403, headers: NO_STORE });
  }
  const admin = await callerAdmin(request);
  if (!admin) {
    return NextResponse.json({ error: "admin required" }, { status: 401, headers: NO_STORE });
  }
  const sessionIds = (new URL(request.url).searchParams.get("sessionId") || "")
    .split(",")
    .map((id: string) => id.trim())
    .filter(Boolean);
  if (sessionIds.length === 0) {
    return NextResponse.json({ error: "sessionId required" }, { status: 400, headers: NO_STORE });
  }
  const removed = deleteSessionMedia(admin, sessionIds);
  return NextResponse.json({ ok: true, removed }, { headers: NO_STORE });
}

function snapshotUrl(filePath: string): string {
  return `/api/session-media?path=${encodeURIComponent(filePath)}`;
}

function thumbnailResponse(thumbnail: Thumbnail): Response {
  return new Response(thumbnail.body as unknown as BodyInit, {
    headers: {
      ...IMMUTABLE,
      "Content-Type": thumbnail.contentType,
      "Content-Length": String(thumbnail.body.length),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function snapshotStatus(result: Extract<SnapshotResult, { ok: false }>): number {
  switch (result.reason) {
    case "missing":
      return 404;
    case "too-large":
      return 413;
    case "not-image":
      return 415;
    case "bad-session":
    case "bad-path":
      return 400;
    default:
      return 500;
  }
}
