import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { getRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath } from "@/lib/session-reader";
import { generatePlanTitle, TitleTimeoutError } from "@/lib/session-title";
import { fileIsUnder, resolveWebSessionDirAsync, withWebAdmin } from "@/lib/web-admin-scope";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return withWebAdmin(req, async () => {
    const body = await req.json().catch(() => null);
    if (typeof body?.text !== "string" || !body.text.trim()) {
      return Response.json({ error: "Expected non-empty text" }, { status: 400 });
    }

    const { id } = await ctx.params;
    const file = await resolveSessionPath(id);
    const dir = await resolveWebSessionDirAsync();
    const session = getRpcSession(id);
    if (!file || (dir && !fileIsUnder(file, dir)) || (session && session.sessionFile !== file)) {
      return Response.json({ error: "Session not found" }, { status: 404 });
    }
    if (!session?.isAlive()) {
      return Response.json({ error: "Session is not active" }, { status: 409 });
    }

    try {
      const title = await generatePlanTitle(session.inner as unknown as AgentSession, body.text);
      if (!session.isAlive() || getRpcSession(id) !== session || session.sessionFile !== file) {
        return Response.json({ error: "Session changed" }, { status: 409 });
      }
      return Response.json({ title });
    } catch (error) {
      if (error instanceof TitleTimeoutError) {
        return Response.json({ error: "Title generation timed out" }, { status: 504 });
      }
      return Response.json({ error: "Title generation failed" }, { status: 502 });
    }
  });
}
