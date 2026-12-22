import { NextResponse } from "next/server";
import { commandPlan } from "@/lib/plan-runner";
import { readPlan } from "@/lib/plan-store";
import { resolveSessionPath } from "@/lib/session-reader";
import { withWebAdmin } from "@/lib/web-admin-scope";

function view(file: string, sessionId: string) {
  const state = readPlan(file, sessionId);
  return {
    on: state.on,
    slots: state.slots.map((slot) => ({
      id: slot.id,
      title: slot.title ?? "",
      text: slot.text,
      at: slot.at,
      status: slot.status,
    })),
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
  const body = await req.json().catch(() => null) as {
    on?: unknown;
    add?: { title?: unknown; text?: unknown; at?: unknown };
    update?: { id?: unknown; title?: unknown; text?: unknown; at?: unknown };
    remove?: unknown;
  } | null;
  const add = body?.add && typeof body.add === "object"
    ? {
      text: typeof body.add.text === "string" ? body.add.text : "",
      at: typeof body.add.at === "string" ? body.add.at : "",
      ...(typeof body.add.title === "string" ? { title: body.add.title } : {}),
    }
    : undefined;
  const update = body?.update && typeof body.update === "object"
    ? {
      id: typeof body.update.id === "string" ? body.update.id : "",
      ...(typeof body.update.title === "string" ? { title: body.update.title } : {}),
      ...(typeof body.update.text === "string" ? { text: body.update.text } : {}),
      ...(typeof body.update.at === "string" ? { at: body.update.at } : {}),
    }
    : undefined;
  try {
    commandPlan(file, id, {
      on: typeof body?.on === "boolean" ? body.on : undefined,
      add,
      update,
      remove: typeof body?.remove === "string" ? body.remove : undefined,
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : "bad";
    return NextResponse.json({ error: code }, { status: 400 });
  }
  return NextResponse.json(view(file, id));
}
