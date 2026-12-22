import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const stubs = new Map([
  ["@/lib/session-reader", "export const resolveSessionPath = id => id === 'foreign' ? '/other/s' : `/me/${id}`"],
  ["@/lib/rpc-manager", "export const getRpcSession = () => globalThis.proposalSession"],
  ["@/lib/web-admin-scope", `export const withWebAdmin = (_, fn) => fn(),
    resolveWebSessionDirAsync = () => '/me/', fileIsUnder = (file, dir) => file.startsWith(dir)`],
]);
const hooks = registerHooks({
  resolve(name, ctx, next) {
    if (stubs.has(name)) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(stubs.get(name))}` };
    if (name === "@/lib/session-title") return next(new URL("./session-title.ts", import.meta.url).href, ctx);
    return next(name, ctx);
  },
});
const { POST } = await import("../app/api/sessions/[id]/tasks/propose/route.ts");
hooks.deregister();

const draft = { title: "复核旋转框", warehouses: [], repo: "", goal: "obb", ocr: false, concurrency: 1 };
function setup(t, reply) {
  const calls = [];
  const agent = {
    state: { model: { id: "mock", reasoning: false }, get messages() { throw Error("read history"); } },
    streamFunction(model, context, options) {
      calls.push({ model, context, options });
      return { result: () => ({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify(reply()) }] }) };
    },
  };
  globalThis.proposalSession = { sessionFile: "/me/s", isAlive: () => true, inner: { agent } };
  t.after(() => { delete globalThis.proposalSession; });
  return calls;
}
async function post(text, status = 200, id = "s") {
  const response = await POST({ json: async () => ({ text }) }, { params: Promise.resolve({ id }) });
  assert.equal(response.status, status);
  return response.json();
}

test("only the current request reaches the model; scope and whole mentions come from input", async t => {
  const text = "用 @code/home/Algo/ 复核 @data_1/、@乙 的旋转框，只看前 5 张，不写入。";
  const repo = "@code/home/Algo/";
  const calls = setup(t, () => ({ ...draft, scope: "全部", repo,
    warehouses: ["@data_1/", "@data", "@乙", "@乙", "@fake", repo] }));
  assert.deepEqual(await post(text), { ...draft, repo, warehouses: ["@data_1/", "@乙"], scope: text });
  assert.equal(calls.length, 1);
  const [{ context, options }] = calls;
  assert.equal(context.tools, undefined);
  assert.deepEqual(context.messages.map(m => m.role), ["system", "user"]);
  assert.deepEqual(context.messages[1].content, [{ type: "text", text }]);
  assert.equal(options.cacheRetention, "none");
});

test("no default repo, email, bare name or subpath expansion", async t => {
  setup(t, () => ({ ...draft, repo: "@code/home/default/", warehouses: ["@data", "@mail", "@a/"] }));
  const text = "data user@mail @a/only.png";
  assert.deepEqual(await post(text), { ...draft, scope: text });
});

test("invalid input, wrong session and inactive session never call the model", async t => {
  const calls = setup(t, () => draft);
  await post(" ", 400);
  await post("a".repeat(6001), 400);
  globalThis.proposalSession.sessionFile = "/other/s";
  await post("task", 404);
  await post("task", 404, "foreign");
  globalThis.proposalSession = undefined;
  await post("task", 409);
  assert.equal(calls.length, 0);
});

test("reject invalid output and discard stale results", async t => {
  let changed = false;
  setup(t, () => {
    if (!changed) return { ...draft, concurrency: 100 };
    globalThis.proposalSession = undefined;
    return draft;
  });
  await post("task", 502);
  changed = true;
  await post("task", 409);
});
