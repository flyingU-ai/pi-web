import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { createJiti } from "jiti";
import { NextRequest } from "next/server.js";

// platform_pi_web_ticket.issue_admin_ticket("flyingu", secret="vision-tests-only",
// now_ms=1700000000000, seat_id="test-seat-1"), and the legacy version without seat_id.
const NOW = 1_700_000_000_000;
const SECRET = "vision-tests-only";
const BINDING = "b8a46cccab4c372fccac5c11465034a2a727d2bc391ecd0c58c15073e41fa4e9";
const TICKET = "v1.eyJsIjoiZmx5aW5ndSIsImUiOjE3MDAwMDAzMDAwMDAsImIiOiJiOGE0NmNjY2FiNGMzNzJmY2NhYzVjMTE0NjUwMzRhMmE3MjdkMmJjMzkxZWNkMGM1OGMxNTA3M2U0MWZhNGU5In0.E-FUTOmVRblamPErMPLJYFD9kaE6bEGQ23_7Wf8RsCA";
const LEGACY = "v1.eyJsIjoiZmx5aW5ndSIsImUiOjE3MDAwMDAzMDAwMDB9.sZar4YCGEgH34ZToARQW_ruOrfDg5oPzA3x3bO9X5Xs";
const RUN = "01ab".repeat(8);
const STATUS = { action: "status", run_id: RUN };
const PLAN = {
  action: "plan",
  targets: [{ task_id: "测试", sample_ids: ["测试:板1"], ids: [0, 13], exclude_ids: [2] }],
  modes: ["blank", "rdet", "repair"], workers: 6,
};

const env = process.env;
process.env = { ...env, PI_WEB_TICKET_SECRET: SECRET, PI_WEB_TICKET_SECRET_FILE: "/dev/null", PI_WEB_PASSWORD: "" };
after(() => { process.env = env; });
beforeEach((t) => {
  t.mock.method(Date, "now", () => NOW + 123);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); });
});

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../", import.meta.url)) }, fsCache: false });
const tickets = await jiti.import("./admin-ticket.ts");
const { currentWebAdmin, currentWebAdminBinding, runWithWebAdmin, withWebAdmin } = await jiti.import("./web-admin-scope.ts");
const { proxy } = await jiti.import("../proxy.ts");
const { createVisionTaskExtension } = await jiti.import("./vision-task.ts");

function request(cookie = "", path = "/api/agent/chat", headers = {}) {
  return new NextRequest(`http://localhost${path}`, { headers: { host: "localhost", cookie: `aoi_admin=${cookie}`, ...headers } });
}

function login(ticket = TICKET) {
  const response = proxy(request("", `/?ticket=${ticket}&admin=flyingu`));
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "http://localhost/");
  assert.equal(response.cookies.get("aoi_leaf").value, "flyingu");
  const cookie = response.cookies.get("aoi_admin");
  assert.equal(cookie.httpOnly, true);
  return cookie.value;
}

function register(owner = () => "flyingu", chat = () => "chat:1") {
  const tools = [];
  createVisionTaskExtension(chat, owner)({ registerTool: tool => tools.push(tool) });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "vision_task");
  return tools[0];
}

function invoke(tool, args, id = "call|1") {
  return runToolCall({ type: "toolCall", id, name: tool.name, arguments: args }, {
    tools: [tool], context: { messages: [] }, assistantMessage: { role: "assistant", content: [] },
  });
}

function signed(body) {
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `v1.${payload}.${createHmac("sha256", SECRET).update(payload).digest("base64url")}`;
}

test("Python tickets exchange for signed HttpOnly cookies; legacy logins carry no seat", () => {
  assert.equal(tickets.signAdminTicket("flyingu", SECRET, NOW, undefined, BINDING), TICKET);
  assert.equal(tickets.signAdminTicket("flyingu", SECRET, NOW), LEGACY);
  assert.equal(tickets.verifyAdminTicket(TICKET, SECRET), "flyingu");
  assert.equal(tickets.verifyAdminTicket(TICKET, SECRET, NOW + 300_001), "");
  assert.equal(tickets.verifyAdminCookie(TICKET, SECRET), "");
  const cookie = login();
  assert.equal(tickets.verifyAdminTicket(cookie, SECRET), "");
  assert.equal(tickets.verifyAdminCookie(cookie, SECRET), "flyingu");
  for (const path of ["/", "/?session=chat", "/api/agent/new", "/api/agent/chat"]) {
    const req = request(cookie, path);
    const response = proxy(req);
    assert.equal(response.status, 200);
    assert.equal(response.cookies.has("aoi_admin"), false);
    assert.equal(withWebAdmin(req, currentWebAdminBinding), BINDING);
  }
  const legacy = login(LEGACY);
  assert.equal(withWebAdmin(request(legacy), currentWebAdmin), "flyingu");
  assert.equal(withWebAdmin(request(legacy), currentWebAdminBinding), "");
});

test("API ticket exchange replaces the old seat for the current route as well", () => {
  for (const [prior, ticket, expected] of [[login(), LEGACY, ""], [login(LEGACY), TICKET, BINDING]]) {
    const res = proxy(request(prior, `/api/agent/chat?ticket=${ticket}`));
    assert.equal(res.status, 200);
    const forwarded = new Request("http://localhost/api/agent/chat", { headers: { cookie: res.headers.get("x-middleware-request-cookie") } });
    assert.equal(withWebAdmin(forwarded, currentWebAdminBinding), expected);
    assert.equal(withWebAdmin(request(res.cookies.get("aoi_admin").value), currentWebAdminBinding), expected);
  }
});

test("malformed, wrong-leaf and tampered bindings fail even with an otherwise valid login", () => {
  for (const [l, b] of [["alice", BINDING], ...[null, 1, "", BINDING.slice(1), BINDING + "0", BINDING.toUpperCase(), "g".repeat(64)].map(b => ["flyingu", b])]) {
    const claims = { l, e: NOW + 5000, b };
    assert.equal(tickets.verifyAdminTicket(signed(claims), SECRET), "");
    assert.equal(tickets.verifyAdminCookie(signed({ ...claims, k: "c" }), SECRET), "");
    assert.throws(() => tickets.signAdminCookie(l, SECRET, NOW, 5000, b));
  }
  const altered = tickets.signAdminCookie("flyingu", SECRET, NOW, undefined, "1".repeat(64)).split(".");
  altered[2] = login().split(".")[2];
  assert.equal(proxy(request(altered.join("."))).status, 401);
  assert.equal(proxy(request(login(), `/?ticket=${TICKET}x`)).status, 401);
});

test("concurrent requests isolate seats; nested, mismatched and synthetic scopes cannot inherit proof", async () => {
  const first = login();
  const second = tickets.signAdminCookie("flyingu", SECRET, NOW, undefined, "2".repeat(64));
  await Promise.all([first, second].map((cookie, i) => withWebAdmin(request(cookie), async () => {
    await new Promise(resolve => setImmediate(resolve));
    const expected = i ? "2".repeat(64) : BINDING;
    assert.equal(currentWebAdminBinding(), expected);
    for (const req of [request(cookie, "/?admin=alice"), request(cookie, "/", { "x-aoi-admin": "alice" }), request("")]) {
      assert.equal(withWebAdmin(req, currentWebAdmin), "");
      assert.equal(withWebAdmin(req, currentWebAdminBinding), "");
    }
    await runWithWebAdmin("flyingu", async () => {
      await Promise.resolve();
      assert.equal(currentWebAdmin(), "flyingu");
      assert.equal(currentWebAdminBinding(), "");
    });
    assert.equal(currentWebAdminBinding(), expected);
  })));
  assert.equal(currentWebAdminBinding(), "");
  assert.equal(currentWebAdmin(), "");
});

test("no fetch for missing seat, fake text/header, other admin, mismatched owner or empty chat", async () => {
  const cookie = login();
  let owner = "flyingu";
  const tool = withWebAdmin(request(cookie), () => register(() => owner));
  const call = () => invoke(tool, STATUS);
  assert.equal((await call()).isError, true);
  assert.equal((await runWithWebAdmin("flyingu", call)).isError, true);
  for (const req of [request(TICKET), request(login(LEGACY)), request("flyingu"), request(cookie + "x"),
    request(tickets.signAdminCookie("alice", SECRET)), request(cookie, "/?admin=alice"),
    request("", `/?admin=flyingu&binding=${BINDING}`, { "x-aoi-admin": "flyingu", "x-vision-binding": BINDING })]) {
    assert.equal((await withWebAdmin(req, call)).isError, true);
  }
  await withWebAdmin(request(cookie), async () => {
    for (owner of ["alice", "FlyingU", "flyingu ", ""]) assert.equal((await call()).isError, true);
    assert.equal((await invoke(register(undefined, () => ""), STATUS)).isError, true);
  });
  assert.equal(fetch.mock.callCount(), 0);
});

test("Pi calls make one signed UTF-8 POST each, preserving plan idempotency and original run_id", async () => {
  let chat = "before";
  const tool = register(undefined, () => chat);
  chat = "chat:1";
  assert.equal(tool.exposure, "model-only");
  assert.match(tool.description, /PLANNED/);
  const id = "call|测试 #1";
  const cookie = login();
  await withWebAdmin(request(cookie), async () => {
    for (const [action, state] of [["plan", "PLANNING"], ["plan", "PLANNING"], ["status", "PLANNING"],
      ["status", "PLANNED"], ["start", "RUNNING"], ["pause", "PAUSED"], ["resume", "RUNNING"]]) {
      const input = action === "plan" ? PLAN : { action, run_id: RUN };
      const summary = state === "PLANNING" ? {} : { total: 2, board_count: 1, workers: 6, modes: PLAN.modes, verified: 1,
        counts: { VERIFIED: 1, PENDING: 1 }, skipped: { PROTECTED: 3 } };
      const reply = { run_id: RUN, state, revision: 1, summary };
      fetch.mock.mockImplementation(async () => Response.json(reply));
      const before = fetch.mock.callCount();
      const result = await invoke(tool, input, id);
      assert.equal(result.isError, false);
      assert.deepEqual(JSON.parse(result.result.content[0].text), reply);
      assert.equal(fetch.mock.callCount(), before + 1);
      const [url, init] = fetch.mock.calls[before].arguments;
      assert.equal(url, "http://127.0.0.1:8800/api/annotation-workspace/vision-tasks");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
      assert.ok(init.signal instanceof AbortSignal);
      const body = Buffer.from(init.body);
      const args = action === "plan" ? { ...PLAN, request_id: id } : input;
      assert.deepEqual(body, Buffer.from(JSON.stringify({ binding: BINDING, chat, timestamp: NOW / 1000, ...args })));
      const expected = createHmac("sha256", SECRET).update(Buffer.concat([Buffer.from("vision-task-v1\n"), body])).digest("hex");
      assert.deepEqual(init.headers, { "Content-Type": "application/json", "X-Vision-Signature": expected });
    }
  });
});

test("reject invalid, broadened or injected parameters before signing, including post-validation edits", async () => {
  const tool = register();
  await withWebAdmin(request(login()), async () => {
    for (const args of [
      { ...STATUS, action: "delete" }, { ...STATUS, run_id: "wrong" }, { ...STATUS, workers: 1 }, { action: "start" },
      { ...PLAN, run_id: RUN }, { ...PLAN, request_id: "override" }, { ...PLAN, binding: BINDING }, { ...PLAN, chat: "other" },
      { ...PLAN, workers: 0 }, { ...PLAN, workers: 7 }, { ...PLAN, workers: 1.5 }, { ...PLAN, targets: [] },
      { ...PLAN, modes: ["gt"] }, { ...PLAN, modes: [] }, { ...PLAN, modes: ["blank", "blank"] },
      ...[{ ids: [] }, { ids: [-1] }, { sample_ids: null }, { sample_ids: [] }, { overwrite: true }]
        .map(extra => ({ ...PLAN, targets: [{ ...PLAN.targets[0], ...extra }] })),
    ]) assert.equal((await invoke(tool, args)).isError, true);
    assert.equal((await tool.execute("id", { ...STATUS, timestamp: 1 })).isError, true);
    assert.equal((await tool.execute("id", STATUS, AbortSignal.abort())).isError, true);
    assert.equal(fetch.mock.callCount(), 0);
  });
});

test("result projection and failure handling never expose login material, raw errors or arbitrary text", async () => {
  const tool = register();
  const cookie = login();
  const leak = [BINDING, SECRET, cookie].join(" ");
  const reply = { run_id: RUN, state: "PLANNED", summary: { total: 3, issues: [leak], error: leak,
    skipped: { [BINDING]: 2 }, verified: SECRET, counts: { PENDING: 3, [cookie]: 1 } }, debug: leak };
  await withWebAdmin(request(cookie), async () => {
    fetch.mock.mockImplementation(async () => Response.json(reply));
    const result = await invoke(tool, STATUS);
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.result.content[0].text).summary, { total: 3, skipped: { OTHER: 2 }, counts: { PENDING: 3, OTHER: 1 } });
    assert.equal(result.result.details, undefined);
    for (const response of [() => new Response(leak, { status: 403 }), () => { throw new Error(leak); },
      () => new Response(leak), () => Response.json({ ...reply, state: SECRET }),
      () => Response.json({ ...reply, run_id: "f".repeat(32) }), () => Response.json({ ...reply, debug: "a".repeat(65536) })]) {
      fetch.mock.mockImplementation(response);
      const error = await invoke(tool, STATUS);
      assert.equal(error.isError, true);
      for (const value of [BINDING, SECRET, cookie]) assert.ok(!JSON.stringify(error.result).includes(value));
    }
  });
});
