import { NextResponse } from "next/server";
import { jsonResponse } from "@/lib/json-response";
import {
  attachSessionProjectInfo,
  getSessionListVersion,
  listAllSessions,
  listSessionSummaries,
  mergeSessionLists,
} from "@/lib/session-reader";
import {
  getCompletionNotificationSuppressedRpcSessionIds,
  getRpcSessionInfos,
  getRunningRpcSessionIds,
} from "@/lib/rpc-manager";
import { startServerPerf } from "@/lib/perf";
import { pruneSessionMedia } from "@/lib/session-media";
import { adminFromRequest, currentWebAdmin, warehouseRoot, withWebAdmin } from "@/lib/web-admin-scope";

export const dynamic = "force-dynamic";

/** Sweep at most hourly; this route polls every few seconds. */
const MEDIA_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let lastMediaSweepAt = 0;

/**
 * Drop media whose session is gone. Runs only on a full listing (a `summary=1`
 * paint is the cheap path and can be served from a stale cache) and only when
 * that listing is non-empty, so a scan that came back empty cannot delete files.
 */
function sweepOrphanedMedia(sessions: ReadonlyArray<{ id: string }>): void {
  const now = Date.now();
  if (now - lastMediaSweepAt < MEDIA_SWEEP_INTERVAL_MS || sessions.length === 0) return;
  lastMediaSweepAt = now;
  const admin = currentWebAdmin();
  const live = new Set(sessions.map((session) => session.id));
  void Promise.resolve().then(() => {
    pruneSessionMedia(admin, live);
  }).catch(() => {
    // A sweep that fails is retried on the next window.
  });
}

export async function GET(req: Request) {
  return withWebAdmin(req, () => getSessions(req));
}

async function getSessions(req: Request) {
  if (warehouseRoot() && !adminFromRequest(req)) {
    return NextResponse.json(
      { error: "admin required" },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }
  const perf = startServerPerf("GET /api/sessions");
  try {
    const searchParams = new URL(req.url).searchParams;
    const force = searchParams.get("force") === "1";
    // `summary=1` serves header/stat metadata so the sidebar can paint without
    // waiting for every session transcript to be parsed.
    const summary = searchParams.get("summary") === "1";
    perf?.span("start");
    const persistedSessionsPromise = summary
      ? listSessionSummaries()
      : listAllSessions({ force });
    // Capture before awaiting: mutations during the scan still require a later refresh.
    const sessionListVersion = getSessionListVersion();
    const [persistedSessions, runtimeSessions] = await Promise.all([
      persistedSessionsPromise,
      attachSessionProjectInfo(getRpcSessionInfos()),
    ]);
    perf?.span("scan+projects");
    const sessions = mergeSessionLists(persistedSessions, runtimeSessions);
    if (!summary) sweepOrphanedMedia(persistedSessions);
    return perf?.attach(jsonResponse(
      req,
      {
        sessions,
        sessionListVersion,
        runningSessionIds: getRunningRpcSessionIds(),
        completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
      },
      { headers: { "Cache-Control": "no-store" } },
    )) ?? jsonResponse(
      req,
      {
        sessions,
        sessionListVersion,
        runningSessionIds: getRunningRpcSessionIds(),
        completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return NextResponse.json(
      { error: String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
