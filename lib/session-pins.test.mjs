import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { pinSession, unpinSession, pinnedSessionIds, readPinsMap, writePinsMap, mergePinMaps } =
  await jiti.import("./session-pins.ts");

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  };
}

test("pins keep insert order and unpin removes only the target", () => {
  const storage = memoryStorage();
  pinSession("admin::pool", "old", storage);
  pinSession("admin::pool", "new", storage);
  assert.deepEqual(pinnedSessionIds("admin::pool", storage), ["new", "old"]);

  unpinSession("admin::pool", "new", storage);
  assert.deepEqual(pinnedSessionIds("admin::pool", storage), ["old"]);
  assert.deepEqual(pinnedSessionIds("", storage), []);
  assert.deepEqual(pinnedSessionIds("admin::missing", storage), []);
});

test("the shared map round-trips and remote scopes win on merge", () => {
  const local = memoryStorage();
  pinSession("admin::a", "s1", local);
  writePinsMap({ ...readPinsMap(local), "admin::b": ["s9"] }, local);
  assert.deepEqual(readPinsMap(local), { "admin::a": ["s1"], "admin::b": ["s9"] });

  const merged = mergePinMaps({ "admin::a": ["s1"], "admin::b": ["s9"] }, { "admin::a": ["s2"] });
  assert.deepEqual(merged, { "admin::a": ["s2"], "admin::b": ["s9"] });
  assert.deepEqual(mergePinMaps({ "admin::a": ["s1"] }, {}), { "admin::a": ["s1"] });
});
