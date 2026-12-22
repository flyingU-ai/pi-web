import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

// Load only the subject, never the production registry, session store or providers.
const source = readFileSync(new URL("./swarm-child.ts", import.meta.url), "utf8");
const load = new Function("exports", "require", ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText);

function fixture({ live = false, file = "/alice/parent", reject = false } = {}) {
  const calls = [];
  const listeners = new Set();
  const emit = event => listeners.forEach(fn => fn(event));
  const session = {
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async send(cmd) {
      calls.push(cmd);
      if (cmd.type === "prompt" && reject) throw new Error("private prompt");
    },
  };
  const modules = {
    "node:crypto": { randomUUID },
    "./web-admin-scope": {
      resolveWebSessionDir: () => "/alice",
      fileIsUnder: (path, dir) => path.startsWith(`${dir}/`),
    },
    "./session-reader": {
      resolveSessionPath: async () => file,
      readSessionHeader(path) {
        calls.push(path);
        return { id: "parent", cwd: "/work" };
      },
    },
    "./rpc-manager": {
      getRpcSession: () => live ? { cwd: "/work", isAlive: () => true } : undefined,
      async startRpcSession(...args) {
        calls.push(args);
        return { session, realSessionId: "child" };
      },
    },
  };
  const api = {};
  load(api, name => modules[name]);
  const run = () => api.launchChild("parent", "task", "title", id => calls.push(id));
  const reply = (stopReason, text) => emit({ type: "message_end", message: {
    role: "assistant", stopReason, content: [{ type: "thinking", thinking: "secret" }, { type: "text", text }],
  } });
  return { run, emit, reply, listeners, calls, session };
}

test("new ordinary session publishes ID before sending, waits through retries and stays usable", async () => {
  const f = fixture();
  let settled = false;
  const result = f.run().finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  const key = f.calls[1][0];
  assert.match(key, /^__new__/);
  assert.deepEqual(f.calls, ["/alice/parent", [key, "", "/work"], "child",
    { type: "set_session_name", name: "title" }, { type: "prompt", message: "task" }]);
  f.reply("error", "private");
  f.emit({ type: "agent_end" });
  f.reply("stop", "answer");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  f.emit({ type: "prompt_done" });
  assert.deepEqual(await result, { id: "child", summary: "answer" });
  assert.equal(f.listeners.size, 0);
  await f.session.send({ type: "prompt", message: "more" });
});

test("live parent needs no disk read; synchronous completion is captured", async () => {
  const f = fixture({ live: true });
  f.session.send = async cmd => {
    if (cmd.type === "prompt") {
      f.reply("stop", "fast");
      f.emit({ type: "prompt_done" });
    }
  };
  assert.equal((await f.run()).summary, "fast");
  assert.equal(f.calls[0][2], "/work");
});

test("foreign cached path is rejected before reading or creating", async () => {
  const f = fixture({ file: "/bob/parent" });
  await assert.rejects(f.run(), /Parent session unavailable/);
  assert.deepEqual(f.calls, []);
});

for (const kind of ["preflight", "prompt_error", "session_shutdown", "error", "aborted", "empty"]) {
  test(`${kind}: reject without leaking payloads and unsubscribe`, async () => {
    const f = fixture({ reject: kind === "preflight" });
    const rejected = assert.rejects(f.run(), { message: "Child first prompt failed" });
    await new Promise(resolve => setImmediate(resolve));
    if (kind === "prompt_error" || kind === "session_shutdown") {
      f.emit({ type: kind, errorMessage: "private" });
    } else if (kind !== "preflight") {
      if (kind !== "empty") f.reply(kind, "private");
      f.emit({ type: "prompt_done" });
    }
    await rejected;
    assert.equal(f.listeners.size, 0);
  });
}
