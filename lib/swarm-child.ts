import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { getRpcSession, startRpcSession, type AgentSessionWrapper } from "./rpc-manager";
import { readSessionHeader, resolveSessionPath } from "./session-reader";
import { fileIsUnder, resolveWebSessionDir } from "./web-admin-scope";

async function parentCwd(id: string) {
  const live = getRpcSession(id);
  if (live?.isAlive()) return live.cwd;

  // The path cache is shared across admins. Check scope before reading a header.
  const dir = resolveWebSessionDir();
  const file = await resolveSessionPath(id);
  if (!file || (dir && !fileIsUnder(file, dir))) return;
  const header = readSessionHeader(file);
  if (header?.id === id) return header.cwd;
}

async function firstReply(session: AgentSessionWrapper, prompt: string): Promise<string> {
  let unsubscribe: (() => void) | undefined;
  const done = new Promise<string>((resolve, reject) => {
    let last: AssistantMessage | undefined;
    unsubscribe = session.onEvent((event) => {
      if (event.type === "message_end") {
        const message = event.message as AssistantMessage | undefined;
        if (message?.role === "assistant") last = message;
      } else if (event.type === "prompt_error" || event.type === "session_shutdown") {
        reject(new Error("Child prompt interrupted"));
      } else if (event.type === "prompt_done") {
        // A failed attempt can be retried. Only judge the final assistant message.
        if (!last || (last.stopReason !== "stop" && last.stopReason !== "length")) {
          reject(new Error("Child prompt failed"));
          return;
        }
        const text = last.content.map(part => part.type === "text" ? part.text : "").join("").trim();
        if (!text) reject(new Error("Missing child reply"));
        else resolve(text.slice(0, 2000));
      }
    });
  });
  try {
    // send acknowledges preflight only; completion may race that acknowledgement.
    const [summary] = await Promise.all([done, session.send({ type: "prompt", message: prompt })]);
    return summary;
  } finally {
    unsubscribe?.();
  }
}

/** Call inside the parent's web-admin scope. The ID can precede the SDK's first flush. */
export async function launchChild(
  parentId: string,
  prompt: string,
  title: string,
  onCreated: (id: string) => void,
): Promise<{ id: string; summary: string }> {
  if (!prompt.trim() || !title.trim()) throw new Error("Child prompt and title required");
  let failure = "Parent session unavailable";
  try {
    const cwd = await parentCwd(parentId);
    if (!cwd) throw new Error(failure);
    failure = "Child session creation failed";
    const model=getRpcSession(parentId)?.inner?.model;
    const key=`__new__${randomUUID()}`;
    const {session,realSessionId:id}=model?await startRpcSession(key,'',cwd,{initialModel:{provider:model.provider,modelId:model.id},allowInitialModelFallback:false}):await startRpcSession(key,'',cwd);
    onCreated(id);
    await session.send({ type: "set_session_name", name: title.trim() });
    failure = "Child first prompt failed";
    return { id, summary: await firstReply(session, prompt) };
  } catch {
    // Job errors may be displayed outside the chat. Never forward SDK/provider payloads.
    throw new Error(failure);
  }
}
