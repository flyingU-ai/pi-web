import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  FLEET_MAX_TOKENS,
  FLEET_SLOT_CTX,
  HEAVY_DIR_LIST_PAGE,
  POOL_ROOT_LIST_CAP,
  isDatePoolRoot,
  isPoolHeavyDir,
  isWalkLikeCommand,
  resolveBashTimeout,
  selectListedDirents,
} = await createJiti(import.meta.url).import("./web-bash-guard.ts");

const POOL = "/dataset/coco_fu/AgentSMarkDatePoolv2";

test("fleet numbers match :8091 per-slot truth", () => {
  assert.equal(FLEET_SLOT_CTX, 131072);
  assert.equal(FLEET_MAX_TOKENS, 16384);
});

test("honors asked bash timeout and does not invent a 60s wall", () => {
  assert.equal(resolveBashTimeout(undefined), undefined);
  assert.equal(resolveBashTimeout(0), undefined);
  assert.equal(resolveBashTimeout(3600), 3600);
  assert.equal(resolveBashTimeout(15), 15);
});

test("classifies DatePool roots for file-index, without bash denies", () => {
  assert.equal(isDatePoolRoot("/dataset/coco_fu/AgentSMarkDatePoolv2"), true);
  assert.equal(isDatePoolRoot("/tmp/DatePool"), true);
  assert.equal(isDatePoolRoot("/tmp/DatePool/smt_benchmark"), false);
  assert.equal(isPoolHeavyDir(POOL), false);
  assert.equal(isPoolHeavyDir(`${POOL}/cache`), true);
  assert.equal(isPoolHeavyDir(`${POOL}/smt_benchmark`), false);
  assert.equal(isPoolHeavyDir(`${POOL}/zyd_431_1130/_crops`), true);
  assert.equal(isPoolHeavyDir(`${POOL}/zyd_431_1130/JPEGImages`), true);
  assert.equal(isDatePoolRoot("/dataset/agentsmark_v2/AgentSMarkDatePoolv2"), true);
  assert.equal(isPoolHeavyDir("/dataset/agentsmark_v2/AgentSMarkDatePoolv2/cache"), true);
});

test("DatePool root lists every warehouse; image seas still page", () => {
  assert.equal(HEAVY_DIR_LIST_PAGE, 80);
  assert.equal(POOL_ROOT_LIST_CAP, 10_000);
  const warehouses = Array.from({ length: 84 }, (_, i) => ({ name: i === 83 ? "zyd_431_1130" : `wh_${String(i).padStart(3, "0")}` }));
  const all = selectListedDirents(warehouses, { poolRoot: true });
  assert.equal(all.truncated, false);
  assert.equal(all.dirents.length, 84);
  assert.ok(all.dirents.some((d) => d.name === "zyd_431_1130"));

  const heavy = selectListedDirents(warehouses, { heavy: true });
  assert.equal(heavy.truncated, true);
  assert.equal(heavy.dirents.length, 80);
  assert.equal(heavy.dirents.some((d) => d.name === "zyd_431_1130"), false);

  const overCap = Array.from({ length: POOL_ROOT_LIST_CAP + 3 }, (_, i) => ({ name: `n_${i}` }));
  overCap.push({ name: "zyd_keep" });
  const capped = selectListedDirents(overCap, { poolRoot: true, preferNames: ["zyd_keep"] });
  assert.equal(capped.truncated, true);
  assert.equal(capped.dirents.length, POOL_ROOT_LIST_CAP);
  assert.ok(capped.dirents.some((d) => d.name === "zyd_keep"));
});

test("walk-like is a classifier, not a deny", () => {
  assert.equal(isWalkLikeCommand("find cache -name '*.jpg'"), true);
  assert.equal(isWalkLikeCommand("ls smt_benchmark | head"), false);
  assert.equal(isWalkLikeCommand("du -sh ."), true);
});
