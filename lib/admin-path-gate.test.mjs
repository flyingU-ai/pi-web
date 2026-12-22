import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const root = mkdtempSync(join(tmpdir(), "pi-web-gate-"));
const warehouse = join(root, "AgentSMarkDatePoolv2");
const sessions = join(root, "session-private");
const prev = {
  ANNOTATION_WORKSPACE_ROOT: process.env.ANNOTATION_WORKSPACE_ROOT,
  PI_WEB_OPEN_FOLDER: process.env.PI_WEB_OPEN_FOLDER,
  PI_WEB_ADMIN_WORKSPACES: process.env.PI_WEB_ADMIN_WORKSPACES,
  PI_WEB_ADMIN_WORKSPACES_FILE: process.env.PI_WEB_ADMIN_WORKSPACES_FILE,
  PI_WEB_TERM_WS_ROOT: process.env.PI_WEB_TERM_WS_ROOT,
  PI_WEB_CODE_ZONES_ROOT: process.env.PI_WEB_CODE_ZONES_ROOT,
  PI_WEB_SESSIONS_ROOT: process.env.PI_WEB_SESSIONS_ROOT,
};

process.env.ANNOTATION_WORKSPACE_ROOT = warehouse;
process.env.PI_WEB_ADMIN_WORKSPACES = "{}";
process.env.PI_WEB_SESSIONS_ROOT = sessions;
delete process.env.PI_WEB_ADMIN_WORKSPACES_FILE;
process.env.PI_WEB_TERM_WS_ROOT = join(root, "term-ws");
delete process.env.PI_WEB_CODE_ZONES_ROOT;

const { bashCommandBlockReason, commandHasGitWrite, gateToolInput } = await createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
}).import("./admin-path-gate.ts");
const { isDataTreeCodeZoneName } = await createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
}).import("./admin-workspaces.ts");

test.after(() => {
  for (const [key, value] of Object.entries(prev)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const gaoleleHome = join(warehouse, ".agent", "code", "gaolele", "home", "zsx_dip_eval");
const flyinguHome = join(warehouse, ".agent", "code", "flyingu", "home");

test("flyingu cannot read or write another login's code home", () => {
  assert.ok(bashCommandBlockReason(`ls ${gaoleleHome}`, "flyingu"));
  assert.ok(bashCommandBlockReason(`cp /tmp/a ${gaoleleHome}/a.py`, "flyingu"));
  const read = { path: gaoleleHome };
  assert.ok(gateToolInput("read", read, "flyingu"));
});

test("flyingu can read DatePool and its own home", () => {
  assert.equal(bashCommandBlockReason(`ls ${join(warehouse, "smt_wh")}`, "flyingu"), null);
  assert.equal(bashCommandBlockReason(`ls ${flyinguHome}`, "flyingu"), null);
  assert.equal(gateToolInput("read", { path: join(warehouse, "bench.json") }, "gaolele"), null);
});

test("an unregistered /home/aoi/hyf path can be read and cannot be written", () => {
  assert.equal(bashCommandBlockReason("ls /home/aoi/hyf/promptDet", "gaolele"), null);
  assert.equal(bashCommandBlockReason("ls /home/aoi/hyf/promptDet", "flyingu"), null);
  assert.equal(gateToolInput("read", { path: "/home/aoi/hyf/prod/README.md" }, "zhuyude"), null);
  assert.ok(bashCommandBlockReason("mkdir -p /home/aoi/hyf/promptDet/new", "flyingu"));
  assert.ok(gateToolInput("write", { path: "/home/aoi/hyf/promptDet/notes.py" }, "gaolele"));
});

test("a registered /home path belongs only to that login", () => {
  const privateRoot = join(root, "private-home");
  mkdirSync(privateRoot);
  const env = {
    ...process.env,
    PI_WEB_ADMIN_WORKSPACES: JSON.stringify({ flyingu: privateRoot }),
  };
  assert.equal(bashCommandBlockReason(`ls ${privateRoot}`, "flyingu", env), null);
  assert.equal(gateToolInput("write", { path: join(privateRoot, "a.py") }, "flyingu", env), null);
  assert.ok(bashCommandBlockReason(`ls ${privateRoot}`, "gaolele", env));
  assert.ok(gateToolInput("read", { path: join(privateRoot, "a.py") }, "zhuyude", env));
});

test("session files stay in the current leaf", () => {
  const own = join(sessions, "zhuyude", "pi", "a.jsonl");
  const ownKey = join(sessions, "zhuyude", "auth.json");
  const otherKey = join(sessions, "a_e91f79d9e0adf148", "auth.json");
  const quarantine = join(sessions, "_quarantine", "pi", "a.jsonl");
  assert.equal(bashCommandBlockReason(`cat ${own}`, "zhuyude"), null);
  assert.equal(gateToolInput("read", { path: ownKey }, "zhuyude"), null);
  assert.equal(gateToolInput("grep", { path: own }, "zhuyude"), null);
  assert.ok(bashCommandBlockReason(`cat ${otherKey}`, "zhuyude"));
  assert.ok(gateToolInput("read", { path: quarantine }, "zhuyude"));
  assert.ok(gateToolInput("find", { path: join(sessions, "_") }, "flyingu"));
  assert.ok(bashCommandBlockReason(`cat ${join(sessions, ".ticket-secret")}`, "zhuyude"));
  assert.ok(gateToolInput("read", { path: "/home/aoi/.pi/agent/provider-runtime-secrets.json" }, "flyingu"));
  assert.ok(bashCommandBlockReason("cat /dataset/pool/.agent/pi-web/provider-runtime-secrets.json", "zhuyude"));
});

test("an unregistered directory under /home/aoi/hyf cannot be created", () => {
  assert.ok(bashCommandBlockReason("mkdir -p /home/aoi/hyf/zsx_dip_eval", "flyingu"));
  assert.ok(bashCommandBlockReason("cp /tmp/a /home/aoi/hyf/zsx_dip_eval/a.py", "flyingu"));
  assert.equal(bashCommandBlockReason("cp /home/aoi/hyf/prod/a.py /tmp/b.py", "flyingu"), null);
  assert.equal(gateToolInput("read", { path: "/home/aoi/hyf/prod/README.md" }, "gaolele"), null);
  assert.ok(gateToolInput("write", { path: "/home/aoi/hyf/zsx_dip_eval/a.py" }, "flyingu"));
});

test("superadmin flyingu can write the production pi-web tree", () => {
  const prev = process.env.PI_WEB_SUPERADMINS;
  process.env.PI_WEB_SUPERADMINS = "flyingu";
  try {
    assert.equal(gateToolInput("write", { path: "/home/aoi/hyf/prod/pi-web/lib/admin-path-gate.ts" }, "flyingu"), null);
    assert.equal(bashCommandBlockReason("mkdir -p /home/aoi/hyf/prod/pi-web/.next", "flyingu"), null);
    assert.equal(gateToolInput("write", { path: "/home/aoi/hyf/prod/agentSMark-web/vendor/pi-web/package.json" }, "flyingu"), null);
    assert.ok(gateToolInput("write", { path: "/home/aoi/hyf/prod/pi-web/lib/admin-path-gate.ts" }, "gaolele"));
    assert.equal(gateToolInput("write", { path: "/home/aoi/hyf/prod/agentSMark/README.md" }, "flyingu"), null);
    assert.equal(bashCommandBlockReason("mkdir -p /home/aoi/hyf/prod/agentSMark-web/tmp", "flyingu"), null);
    assert.equal(bashCommandBlockReason("cd /home/aoi/hyf/prod/agentSMark && git commit -m x", "flyingu"), null);
    assert.equal(bashCommandBlockReason("git -C /home/aoi/hyf/prod/agentSMark-web add app/x.ts", "flyingu"), null);
    assert.ok(gateToolInput("write", { path: "/home/aoi/hyf/prod/agentSMark/backend/x.py" }, "gaolele"));
    assert.ok(gateToolInput("write", { path: "/home/aoi/hyf/prod/agentSMark-web/app/x.ts" }, "gaolele"));
    assert.ok(bashCommandBlockReason("cd /home/aoi/hyf/prod/agentSMark && git commit -m x", "gaolele"));
    assert.ok(bashCommandBlockReason("git -C /home/aoi/hyf/prod/agentSMark-web push origin main", "gaolele"));
    assert.equal(bashCommandBlockReason("git -C /home/aoi/hyf/prod/agentSMark status", "gaolele"), null);
  } finally {
    if (prev === undefined) delete process.env.PI_WEB_SUPERADMINS;
    else process.env.PI_WEB_SUPERADMINS = prev;
  }
});

test("git write commands are told apart from read-only git commands", () => {
  assert.equal(commandHasGitWrite("git status"), false);
  assert.equal(commandHasGitWrite("git -C /tmp/repo log --oneline"), false);
  assert.equal(commandHasGitWrite("git -C /tmp/repo branch"), false);
  assert.equal(commandHasGitWrite("git -C /tmp/repo branch -d old"), true);
  assert.equal(commandHasGitWrite("git config --get user.name"), false);
  assert.equal(commandHasGitWrite("git config user.name x"), true);
  assert.equal(commandHasGitWrite("GIT_AUTHOR_NAME=x git -C /tmp/repo commit -m y"), true);
  assert.equal(commandHasGitWrite("git -C /tmp/repo status && git -C /tmp/repo fetch"), true);
});

test("virtual code/home resolves onto the session login", () => {
  const input = { path: join(warehouse, "code", "home", "a.py") };
  assert.equal(gateToolInput("read", input, "flyingu"), null);
  assert.equal(input.path, join(flyinguHome, "a.py"));
});

test("relative and exposed code/home land on this login", () => {
  const homeFile = join(flyinguHome, "a.md");
  const relative = { path: "code/home/a.md" };
  assert.equal(gateToolInput("read", relative, "flyingu"), null);
  assert.equal(relative.path, homeFile);

  const exposed = { path: join(warehouse, ".agent", "code", "home", "a.md") };
  assert.equal(gateToolInput("read", exposed, "flyingu"), null);
  assert.equal(exposed.path, homeFile);

  const viaData = { file_path: "data/.agent/code/flyingu/home/a.md" };
  assert.equal(gateToolInput("write", viaData, "flyingu"), null);
  assert.equal(viaData.path, homeFile);
  assert.equal(viaData.file_path, homeFile);

  const other = { path: join(warehouse, ".agent", "code", "gaolele", "home", "a.md") };
  assert.ok(gateToolInput("read", other, "flyingu"));
  assert.equal(other.path, join(warehouse, ".agent", "code", "gaolele", "home", "a.md"));

  const bashOwn = { command: "cat data/.agent/code/home/a.md" };
  assert.equal(gateToolInput("bash", bashOwn, "flyingu"), null);
  assert.ok(bashOwn.command.includes(homeFile));

  const bashOther = { command: "cat data/.agent/code/gaolele/home/a.md" };
  assert.ok(gateToolInput("bash", bashOther, "flyingu"));
  assert.ok(bashOther.command.includes("gaolele"));
  assert.equal(bashOther.command.includes(homeFile), false);
});

test("the data tree hides the code parent and keeps the virtual code mount", () => {
  assert.equal(isDataTreeCodeZoneName(join(warehouse, ".agent"), "code"), true);
  assert.equal(isDataTreeCodeZoneName(join(warehouse, ".agent"), "code-homes"), true);
  assert.equal(isDataTreeCodeZoneName(warehouse, "code"), false);
});

test("host-local code-zones and term-ws next to jsonl belong to this login", () => {
  const host = join(root, "host-local");
  const zones = join(host, "code-zones");
  const term = join(host, "term-ws");
  mkdirSync(join(zones, "flyingu", "home"), { recursive: true });
  mkdirSync(join(zones, "gaolele", "home"), { recursive: true });
  mkdirSync(join(term, "flyingu"), { recursive: true });
  mkdirSync(join(term, "gaolele"), { recursive: true });
  mkdirSync(join(host, "flyingu", "pi"), { recursive: true });
  mkdirSync(join(host, "gaolele", "pi"), { recursive: true });
  const env = {
    ...process.env,
    ANNOTATION_WORKSPACE_ROOT: warehouse,
    PI_WEB_SESSIONS_ROOT: host,
    PI_WEB_CODE_ZONES_ROOT: zones,
    PI_WEB_TERM_WS_ROOT: term,
  };
  const ownHome = join(zones, "flyingu", "home", "a.md");
  const ownTerm = join(term, "flyingu");
  const ownJsonl = join(host, "flyingu", "pi", "a.jsonl");

  const relative = { path: "code/home/a.md" };
  assert.equal(gateToolInput("read", relative, "flyingu", env), null);
  assert.equal(relative.path, ownHome);

  const exposed = { path: join(warehouse, ".agent", "code", "home", "a.md") };
  assert.equal(gateToolInput("read", exposed, "flyingu", env), null);
  assert.equal(exposed.path, ownHome);

  const bashOwn = { command: `cat ${join(warehouse, ".agent", "code", "home", "a.md")}` };
  assert.equal(gateToolInput("bash", bashOwn, "flyingu", env), null);
  assert.ok(bashOwn.command.includes(ownHome));

  assert.equal(gateToolInput("read", { path: ownHome }, "flyingu", env), null);
  assert.equal(bashCommandBlockReason(`ls ${ownTerm}`, "flyingu", env), null);
  assert.equal(bashCommandBlockReason(`cd ${ownTerm} && ls code/home`, "flyingu", env), null);
  assert.equal(gateToolInput("read", { path: ownJsonl }, "flyingu", env), null);

  assert.ok(gateToolInput("read", { path: join(zones, "gaolele", "home", "a.md") }, "flyingu", env));
  assert.ok(bashCommandBlockReason(`ls ${join(term, "gaolele")}`, "flyingu", env));
  assert.ok(gateToolInput("read", { path: join(host, "gaolele", "pi", "a.jsonl") }, "flyingu", env));
  assert.ok(bashCommandBlockReason(`cat ${join(host, ".ticket-secret")}`, "flyingu", env));
  assert.ok(bashCommandBlockReason(`ls ${zones}`, "flyingu", env));
  assert.ok(bashCommandBlockReason(`ls ${term}`, "flyingu", env));
  assert.ok(bashCommandBlockReason(`ls ${host}`, "flyingu", env));
});

test("an attached DatePool can be read and cannot be written", () => {
  const attach = join(root, "agentsmark_v2", "AgentSMarkDatePoolv2");
  mkdirSync(attach, { recursive: true });
  const env = {
    ...process.env,
    PI_WEB_DATA_POOLS: `next|新池|${attach}|attach`,
  };
  assert.equal(bashCommandBlockReason(`ls ${attach}`, "flyingu", env), null);
  assert.equal(gateToolInput("read", { path: join(attach, "a.json") }, "flyingu", env), null);
  assert.ok(bashCommandBlockReason(`mkdir -p ${attach}/new`, "flyingu", env));
  assert.ok(gateToolInput("write", { path: join(attach, "notes.md") }, "flyingu", env));
});
