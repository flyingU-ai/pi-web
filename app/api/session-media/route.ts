import { NextResponse } from "next/server";
import { getAllowedFileRoots, isFilePathAllowed } from "@/lib/file-access";
import { encodeFilePathForApi } from "@/lib/file-paths";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { snapshotSessionImage, type SnapshotResult } from "@/lib/session-media";
import { isFilePathReferencedBySession } from "@/lib/session-file-references";
import { adminFromRequest, resolveCurrentAdminAsync } from "@/lib/web-admin-scope";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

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
  const admin = (await resolveCurrentAdminAsync()) || adminFromRequest(request);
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
      url: `/api/files/${encodeFilePathForApi(result.path)}?type=read`,
      bytes: result.bytes,
      deduped: result.deduped,
    },
    { headers: NO_STORE },
  );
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
