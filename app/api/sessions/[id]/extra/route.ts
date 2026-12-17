import { NextResponse } from "next/server";
import { readExtra } from "@/lib/extra-store";
import { applyExtraSwitch } from "@/lib/extra-runner";
import { resolveSessionPath } from "@/lib/session-reader";
import { withWebAdmin } from "@/lib/web-admin-scope";

function view(state: ReturnType<typeof readExtra>) {
  return {
    on: state.on,
    phase: state.phase,
    note: state.note,
    watching: state.watching,
    project: state.projectName,
    rounds: state.rounds.slice(-10),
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
  return NextResponse.json(view(readExtra(file, id)));
}

async function writeView(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const file = await resolveSessionPath(id);
  if (!file) return NextResponse.json({ error: "Session not found" }, { status: 404 });
  const body = await req.json() as { on?: unknown };
  if (typeof body.on !== "boolean") {
    return NextResponse.json({ error: "on must be boolean" }, { status: 400 });
  }
  return NextResponse.json(view(applyExtraSwitch(file, id, body.on)));
}
