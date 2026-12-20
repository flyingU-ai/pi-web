import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  adminDefaultIfVisible,
  enabledModelsForAdmin,
  modelsMissingFromSnapshot,
  readAdminDefaultModel,
  readAdminEnabledModels,
  writeAdminDefaultModel,
  writeAdminEnabledModels,
} = await jiti.import("./admin-enabled-models.ts");

test("model toggles stay in the admin leaf", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-enabled-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.PI_WEB_SESSIONS_ROOT;
  const previousWarehouse = process.env.ANNOTATION_WORKSPACE_ROOT;
  process.env.PI_WEB_SESSIONS_ROOT = root;
  process.env.ANNOTATION_WORKSPACE_ROOT = root;
  const shared = join(root, "settings.json");
  writeFileSync(shared, JSON.stringify({ enabledModels: ["llamacpp/**", "qwen-token-plan/*"] }));
  try {
    assert.equal(readAdminEnabledModels("flyingu"), undefined);
    writeAdminEnabledModels("flyingu", ["llamacpp/**"]);
    assert.deepEqual(readAdminEnabledModels("flyingu"), ["llamacpp/**"]);
    assert.equal(readAdminEnabledModels("gaolele"), undefined);
    assert.equal(readFileSync(shared, "utf8").includes("qwen-token-plan"), true);
    assert.equal(readAdminEnabledModels("_"), undefined);
    const settings = { getEnabledModels: () => ["llamacpp/**", "deepseek/*", "qwen-token-plan-cn/qwen3.8-max"] };
    assert.deepEqual(enabledModelsForAdmin(settings, "gaolele"), ["llamacpp/**"]);
    mkdirSync(join(root, "zhuyude"));
    writeFileSync(join(root, "zhuyude", "auth.json"), JSON.stringify({
      "qwen-token-plan-cn": { type: "api_key", key: "test-only" },
    }));
    assert.deepEqual(enabledModelsForAdmin(settings, "zhuyude"), [
      "llamacpp/**",
      "qwen-token-plan-cn/qwen3.8-max",
    ]);
    assert.deepEqual(enabledModelsForAdmin({ getEnabledModels: () => ["llamacpp/**"] }, "zhuyude"), [
      "llamacpp/**",
    ]);
    const deepseek = modelsMissingFromSnapshot([], new Set(["deepseek", "qwen-token-plan-cn"]));
    assert.ok(deepseek.some((model) => model.provider === "deepseek"));
    assert.ok(deepseek.some((model) => model.provider === "qwen-token-plan-cn"));
    assert.equal(modelsMissingFromSnapshot(deepseek, new Set(["deepseek"])).some((model) => model.provider === "deepseek"), false);
    writeAdminDefaultModel("flyingu", { provider: "qwen-token-plan-cn", modelId: "deepseek-v4.1-flash-1214" });
    assert.deepEqual(readAdminDefaultModel("flyingu"), {
      provider: "qwen-token-plan-cn",
      modelId: "deepseek-v4.1-flash-1214",
    });
    assert.equal(readAdminDefaultModel("gaolele"), undefined);
    assert.equal(readFileSync(shared, "utf8").includes("deepseek-v4.1-flash-1214"), false);
    const visible = [{ provider: "llamacpp", id: "Qwen/Qwen3.8-27B-FP8" }];
    assert.equal(adminDefaultIfVisible("flyingu", visible), undefined);
    visible.push({ provider: "qwen-token-plan-cn", id: "deepseek-v4.1-flash-1214" });
    assert.equal(adminDefaultIfVisible("flyingu", visible)?.modelId, "deepseek-v4.1-flash-1214");
  } finally {
    if (previous === undefined) delete process.env.PI_WEB_SESSIONS_ROOT;
    else process.env.PI_WEB_SESSIONS_ROOT = previous;
    if (previousWarehouse === undefined) delete process.env.ANNOTATION_WORKSPACE_ROOT;
    else process.env.ANNOTATION_WORKSPACE_ROOT = previousWarehouse;
  }
});
