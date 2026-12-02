import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { terminalFailureMessage } = await createJiti(import.meta.url).import("./terminal-client.ts");

test("plain 403 body is shown instead of empty JSON", () => {
  assert.match(
    terminalFailureMessage(403, "管理员身份不一致"),
    /管理员身份不一致/,
  );
  assert.equal(terminalFailureMessage(403, '{"error":"管理员身份不一致"}'), "管理员身份不一致");
  assert.match(terminalFailureMessage(403, ""), /empty or invalid JSON/);
});
