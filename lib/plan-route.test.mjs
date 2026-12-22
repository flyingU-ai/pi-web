import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("Plan API preserves legacy slots and only commits matching automatic titles", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "plan-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "session.jsonl");
  const path = `${file}.plan.json`;
  const stubs = new Map([
    ["next/server", "export const NextResponse = Response"],
    ["@/lib/session-reader", `export const resolveSessionPath = () => ${JSON.stringify(file)}`],
    ["@/lib/web-admin-scope", "export const withWebAdmin = (_, fn) => fn()"],
    ["./web-admin-scope", "export const fileIsUnder = () => false, sessionsStoreRoot = () => ''"],
    ["./rpc-manager", "export const getRpcSession = () => undefined, startRpcSession = () => assert.fail()"],
  ]);
  const hooks = registerHooks({
    resolve(name, ctx, next) {
      if (stubs.has(name)) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(stubs.get(name))}` };
      if (/^(?:@\/lib\/|\.\/)plan-(runner|send|store)$/.test(name)) {
        return next(new URL(`${name.split("/").at(-1)}.ts`, import.meta.url).href, ctx);
      }
      return next(name, ctx);
    },
  });
  t.after(() => hooks.deregister());
  const { POST, GET } = await import("../app/api/sessions/[id]/plan/route.ts");
  const ctx = { params: Promise.resolve({ id: "s" }) };
  async function post(body, status = 200) {
    const response = await POST({ json: async () => body }, ctx);
    assert.equal(response.status, status);
    return response.json();
  }
  const old = { id: "old", title: "legacy", text: "body", at: new Date(Date.now() - 1).toISOString(), status: "waiting" };
  writeFileSync(path, JSON.stringify({ on: false, sessionId: "s", slots: [old] }));
  const at = new Date(Date.now() + 3600000).toISOString();
  const added = await post({ add: { text: "body", at, title: "temp", titleSource: "fallback" } });
  assert.equal(added.on, false);
  assert.equal(added.slots[0].titleSource, "manual");
  const id = added.slots.at(-1).id;
  assert.notEqual(id, old.id);
  const update = { id, title: "generated", titleSource: "auto", expectedText: "body" };
  const before = readFileSync(path, "utf8");
  for (const extra of [{ id: old.id }, { expectedText: "different" }, { at }, { titleSource: "invalid" }]) {
    await post({ update: { ...update, ...extra } }, 400);
    assert.equal(readFileSync(path, "utf8"), before);
  }
  const saved = await post({ update });
  assert.equal(saved.on, false);
  assert.deepEqual(saved.slots.at(-1), { ...added.slots.at(-1), title: "generated", titleSource: "auto" });
  assert.deepEqual(await (await GET({}, ctx)).json(), saved);
  const resumed = await post({ on: true });
  assert.deepEqual(resumed.slots.map((s) => s.status), ["missed", "waiting"]);
  assert.equal((await post({ on: false })).slots.length, 2);
  assert.deepEqual((await post({ clear: true })).slots, [resumed.slots[0]]);
});
