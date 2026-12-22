import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";

const titles = await createJiti(import.meta.url).import("./session-title.ts");
const route = new URL("../app/api/sessions/[id]/plan/title/route.ts", import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(route, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function setup(streamFunction) {
  const model = { provider: "test", id: "mock" };
  const state = Object.freeze({ model, get messages() { throw Error("history accessed"); } });
  const session = {
    sessionFile: "/alice/session", isAlive: () => true,
    inner: { agent: { state, streamFunction } },
  };
  const modules = {
    "@/lib/session-title": titles,
    "@/lib/rpc-manager": { getRpcSession: () => session },
    "@/lib/session-reader": { resolveSessionPath: () => "/alice/session" },
    "@/lib/web-admin-scope": {
      withWebAdmin: (_, run) => run(), resolveWebSessionDirAsync: () => "/alice",
      fileIsUnder: (file, dir) => file.startsWith(dir + "/"),
    },
  };
  const api = {};
  new Function("require", "exports", outputText)((name) => modules[name], api);
  const post = (text) => api.POST({ json: async () => ({ text }) }, { params: { id: "session" } });
  return { post, session, model };
}

test("plan title uses only the draft and the live model", async () => {
  const { post, model } = setup((selected, context, options) => {
    assert.equal(selected, model);
    assert.equal(context.tools, undefined);
    assert.deepEqual(context.messages.filter(m => m.role === "user").map(m => m.content),
      [[{ type: "text", text: "draft" }]]);
    assert.equal(options.cacheRetention, "none");
    assert.ok(options.sessionId);
    return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: '"Title"' }] }) };
  });
  assert.deepEqual(await (await post(" draft ")).json(), { title: "Title" });
});

test("invalid input and mismatched session paths never reach the provider", async () => {
  const stream = test.mock.fn();
  const { post, session } = setup(stream);
  for (const value of [null, 1, "  "]) assert.equal((await post(value)).status, 400);
  session.sessionFile = "/bob/session";
  assert.equal((await post("draft")).status, 404);
  assert.equal(stream.mock.callCount(), 0);
});

test("timeout ends an unresponsive provider request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  const { post } = setup((_, __, options) => {
    started.resolve(options.signal);
    return new Promise(() => {});
  });
  const response = post("draft");
  const signal = await started.promise;
  t.mock.timers.tick(30_000);
  assert.ok(signal.aborted);
  assert.equal((await response).status, 504);
});
