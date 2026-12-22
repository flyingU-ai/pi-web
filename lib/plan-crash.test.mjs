import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Each pass starts with fresh timers, module state and RPC mocks.
async function worker() {
  const { registerHooks } = await import("node:module");
  const { appendFileSync } = await import("node:fs");
  const [root, phase] = process.argv.slice(1);
  globalThis.start = () => {
    if (phase === "before") process.exit(42);
    return { session: { isRunning: () => false, send(command) {
      appendFileSync(`${root}/calls`, command.message);
      if (phase === "after") process.exit(42);
      if (phase === "error") throw new Error("busy");
    } } };
  };
  const mocks = new Map([
    ["./rpc-manager", "export const getRpcSession = () => null, startRpcSession = globalThis.start"],
    ["./web-admin-scope", "export const sessionsStoreRoot = () => process.argv[1], fileIsUnder = () => true"],
  ]);
  registerHooks({ resolve(name, context, next) {
    if (mocks.has(name)) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(mocks.get(name))}` };
    return next(name.startsWith("./plan-") && !name.endsWith(".ts") ? `${name}.ts` : name, context);
  } });
  const { resumePlanLoops } = await import("./plan-runner.ts");
  resumePlanLoops();
  await new Promise(resolve => setTimeout(resolve, 40));
}

for (const phase of ["before", "after", "error", "success"]) {
  test(`Plan ${phase}: restart within grace never repeats an attempt`, t => {
    const root = mkdtempSync(join(tmpdir(), "plan-crash-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, "user", "pi");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "s.jsonl.plan.json");
    const slot = { id: "a", at: new Date().toISOString(), text: "body", status: "waiting" };
    writeFileSync(path, JSON.stringify({ sessionId: "s", on: true, slots: [slot] }));
    writeFileSync(join(root, "calls"), "");
    function run(mode, status) {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", `await (${worker})();`, root, mode], {
        cwd: new URL(".", import.meta.url), encoding: "utf8", timeout: 5000,
      });
      assert.equal(result.status, status, result.stderr);
    }
    run(phase, ["before", "after"].includes(phase) ? 42 : 0);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(saved.slots[0].status, phase === "success" ? "sent" : "uncertain");
    assert.ok(saved.slots[0].attemptId);
    run("restart", 0);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), saved);
    assert.equal(readFileSync(join(root, "calls"), "utf8"), phase === "before" ? "" : "body");
  });
}
