import { NextResponse } from "next/server";
import { resolveSessionPath } from "@/lib/session-reader";
import { isBuiltInSubagentsEnabled } from "@/lib/subagent-settings";
import { readUltra, readUltraLimits, setUltraOn } from "@/lib/ultra-mode";
import { withWebAdmin } from "@/lib/web-admin-scope";

function view(file: string, sessionId: string) {
  const state = readUltra(file, sessionId);
  return {
    on: state.on,
    available: isBuiltInSubagentsEnabled(),
    limits: readUltraLimits(),
  };
}

export async function GET(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  return withWebAdmin(req, () => readView(ctx));
}

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  return withWebAdmin(req, () => writeView(req, ctx));
}

async function readView({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const file = await resolveSessionPath(id);
  if (!file) return NextResponse.json({ error: "Session not found" }, { status: 404 });
  return NextResponse.json(view(file, id));
}

async function writeView(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const file = await resolveSessionPath(id);
  if (!file) return NextResponse.json({ error: "Session not found" }, { status: 404 });
  const body = await req.json().catch(() => null) as { on?: unknown } | null;
  if (typeof body?.on !== "boolean") {
    return NextResponse.json({ error: "on must be boolean" }, { status: 400 });
  }
  setUltraOn(file, id, body.on);
  return NextResponse.json(view(file, id));
}
