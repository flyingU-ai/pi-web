import { NextResponse } from "next/server";
import { commandPlan, isPlanSending } from "@/lib/plan-runner";
import { isPlanTitleSource } from "@/lib/plan-send";
import { readPlan } from "@/lib/plan-store";
import { resolveSessionPath } from "@/lib/session-reader";
import { withWebAdmin } from "@/lib/web-admin-scope";

function view(state: ReturnType<typeof readPlan>) {
  return {
    on: state.on,
    slots: state.slots.map((slot) => ({
      id: slot.id,
      title: slot.title ?? "",
      titleSource: slot.titleSource,
      text: slot.text,
      at: slot.at,
      status: slot.status === "uncertain" && isPlanSending(state.sessionId, slot.attemptId) ? "sending" : slot.status,
      attemptId: slot.status === "uncertain" ? slot.attemptId : undefined,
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
  return NextResponse.json(view(readPlan(file, id)));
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
    clear?: unknown;
    add?: { title?: unknown; titleSource?: unknown; text?: unknown; at?: unknown };
    update?: { id?: unknown; title?: unknown; titleSource?: unknown; expectedText?: unknown; text?: unknown; at?: unknown };
    remove?: unknown;
    resolve?: { id?: unknown; attemptId?: unknown; result?: unknown };
  } | null;
  let resolve: { id: string; attemptId: string; result: "sent" | "missed" } | undefined;
  if (body && body.resolve !== undefined) {
    const item = body.resolve;
    if (Object.keys(body).length !== 1 || typeof item?.id !== "string" || typeof item.attemptId !== "string" ||
        (item.result !== "sent" && item.result !== "missed")) {
      return NextResponse.json({ error: "changed" }, { status: 400 });
    }
    resolve = { id: item.id, attemptId: item.attemptId, result: item.result };
  }
  for (const item of [body?.add, body?.update]) {
    if (item?.titleSource !== undefined && !isPlanTitleSource(item.titleSource)) {
      return NextResponse.json({ error: "titleSource" }, { status: 400 });
    }
  }
  if ((body?.update?.expectedText !== undefined && typeof body.update.expectedText !== "string") ||
      (body?.update?.titleSource === "auto" && (body.update.at !== undefined || body.update.text !== undefined))) {
    return NextResponse.json({ error: "auto_patch" }, { status: 400 });
  }
  const add = body?.add && typeof body.add === "object"
    ? {
      text: typeof body.add.text === "string" ? body.add.text : "",
      at: typeof body.add.at === "string" ? body.add.at : "",
      ...(typeof body.add.title === "string" ? { title: body.add.title } : {}),
      titleSource: isPlanTitleSource(body.add.titleSource) ? body.add.titleSource : undefined,
    }
    : undefined;
  const update = body?.update && typeof body.update === "object"
    ? {
      id: typeof body.update.id === "string" ? body.update.id : "",
      titleSource: isPlanTitleSource(body.update.titleSource) ? body.update.titleSource : undefined,
      expectedText: typeof body.update.expectedText === "string" ? body.update.expectedText : undefined,
      ...(typeof body.update.title === "string" ? { title: body.update.title } : {}),
      ...(typeof body.update.text === "string" ? { text: body.update.text } : {}),
      ...(typeof body.update.at === "string" ? { at: body.update.at } : {}),
    }
    : undefined;
  try {
    const state = commandPlan(file, id, {
      on: typeof body?.on === "boolean" ? body.on : undefined,
      clear: body?.clear === true,
      add,
      resolve,
      update,
      remove: typeof body?.remove === "string" ? body.remove : undefined,
    });
    return NextResponse.json(view(state));
  } catch (error) {
    const code = error instanceof Error ? error.message : "bad";
    return NextResponse.json({ error: code }, { status: 400 });
  }
}
