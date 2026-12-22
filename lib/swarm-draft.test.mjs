import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";

const titles = await createJiti(import.meta.url).import("./session-title.ts");
const route = new URL("../app/api/sessions/[id]/swarm/draft/route.ts", import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(route, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function setup(streamFunction, messages = []) {
  const session = {
    sessionFile: "/alice/session", isAlive: () => true,
    inner: {
      sessionManager: { getBranch: () => messages.map(message => ({ type: "message", message })) },
      agent: { state: { model: { provider: "test", id: "mock" } }, streamFunction },
    },
  };
  const modules = {
    'node:fs':{existsSync:()=>true},
    '@/lib/workspace-jobs':{transact:()=>true},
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
  const post = (text,selection) => api.POST({ json: async () => selection===undefined?{text}:{text,selection} }, { params: { id: "session" } });
  return { session, post };
}

const reply = (text, stopReason = "stop") => ({
  result: async () => ({ stopReason, content: [{ type: "text", text }] }),
});

test('selected turns replace history and survive as reviewed shared context',async()=>{
 const stream=test.mock.fn(()=>reply(JSON.stringify({context:'共同目标',targets:['A']})));
 const {session,post}=setup(stream);
 session.inner.sessionManager.getBranch=()=>{throw Error('unselected history read')};
 for(const invalid of ['',null,42,'x'.repeat(12001)])assert.equal((await post('分工',invalid)).status,400);
 const selected='意图：检查 A\n结论：采用标准 R2 password=hidden';
 const output=await (await post('分工',selected)).json();
 assert.match(output.context,/采用标准 R2/);assert.doesNotMatch(output.context,/hidden/);
 assert.equal(stream.mock.callCount(),1);
 const input=JSON.parse(stream.mock.calls[0].arguments[1].messages.find(m=>m.role==='user').content[0].text);
 assert.equal(input.transcript,selected.replace('password=hidden','[redacted]'));
});

test("only bounded branch prose and the instruction reach the tool-free model", async () => {
  const targets = Array.from({ length: 101 }, (_, i) => `G${i}`);
  const stream = test.mock.fn(() => reply("```json\n" + JSON.stringify({
    context: "check sk-sensitive", targets: [" G0 ", "", ...targets], extra: "hidden",
  }) + "\n```"));
  const { post } = setup(stream, [
    { role: "user", content: "散图G api_key=hidden" },
    ...Array.from({ length: 20 }, () => ({ role: "user", content: "x".repeat(2000) })),
    { role: "toolResult", content: "hidden" }, { role: "system", content: "hidden" },
    { role: "assistant", content: [
      { type: "toolCall", text: "hidden" }, { type: "thinking", thinking: "hidden" },
      { type: "image", data: "hidden" }, { type: "text", text: "stem.json" },
    ] },
  ]);
  assert.deepEqual(await (await post("按项目拆分")).json(), {
    context: "check [redacted]", targets: targets.slice(0, 100),
  });
  const [, context, options] = stream.mock.calls[0].arguments;
  assert.equal(context.tools, undefined);
  assert.equal(options.cacheRetention, "none");
  assert.match(JSON.stringify(context.messages.find(m => m.role === "system")), /不得编造范围/);
  const input = JSON.parse(context.messages.find(m => m.role === "user").content[0].text);
  assert.equal(input.text, "按项目拆分");
  assert.ok(input.transcript.length <= 6000);
  assert.match(input.transcript, /散图G[\s\S]*stem.json/);
  assert.doesNotMatch(input.transcript, /hidden|image/);
});

test("reject bad input and mismatched or inactive sessions before generation", async () => {
  const stream = test.mock.fn();
  const { post, session } = setup(stream);
  for (const value of [null, 1, " ", "x".repeat(6001)]) assert.equal((await post(value)).status, 400);
  session.isAlive = () => false;
  assert.equal((await post("draft")).status, 409);
  session.sessionFile = "/bob/session";
  assert.equal((await post("draft")).status, 404);
  assert.equal(stream.mock.callCount(), 0);
});

test("unclear scope allows no targets; a changed session invalidates the draft", async () => {
  const draft = { context: "请确认项目范围", targets: [] };
  const stream = () => reply(JSON.stringify(draft));
  assert.deepEqual(await (await setup(stream).post("拆分项目")).json(), draft);
  const { session, post } = setup(() => {
    session.isAlive = () => false;
    return stream();
  });
  assert.equal((await post("拆分项目")).status, 409);
});

test("provider errors and malformed or incomplete results never leak details", async () => {
  for (const stream of [() => { throw Error("sensitive"); }, () => reply("sensitive"),
    () => reply('{"context":"sensitive","targets":[1]}'),
    () => reply('{"context":"sensitive","targets":[]}', "length")]) {
    const response = await setup(stream).post("draft");
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /sensitive/);
  }
});
