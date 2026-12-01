import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const pool = mkdtempSync(join(tmpdir(), "pi-web-session-media-route-"));
process.env.ANNOTATION_WORKSPACE_ROOT = pool;
delete process.env.PI_WEB_OPEN_FOLDER;
delete process.env.PI_WEB_SESSIONS_ROOT;
delete process.env.PI_WEB_TICKET_SECRET;
delete process.env.PI_WEB_TICKET_SECRET_FILE;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");

const ADMIN = "flyingu";
const SESSION = "01a21c49-36cf-7616-a2e3-e3ce9d251d6a";

test.after(() => rmSync(pool, { recursive: true, force: true }));

function request(body, { json = true } = {}) {
  // A constructed Request carries no Host header, and the origin guard rejects a
  // request that cannot name its host. The unsigned cookie is the login.
  return new Request("http://localhost/api/session-media", {
    method: "POST",
    headers: {
      host: "localhost",
      cookie: `aoi_admin=${ADMIN}`,
      "content-type": json ? "application/json" : "text/plain",
    },
    body: JSON.stringify(body),
  });
}

const call = (req) => POST(req);

function scratch(name, bytes = 32) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-media-src-"));
  const file = join(dir, name);
  writeFileSync(file, Buffer.alloc(bytes, 3));
  return { dir, file };
}

test("requires a JSON body", async () => {
  const { dir, file } = scratch("a.png");
  allowFileRoot(dir, ADMIN);
  const res = await call(request({ path: file, sessionId: SESSION }, { json: false }));
  assert.equal(res.status, 415);
  rmSync(dir, { recursive: true, force: true });
});

test("refuses a path no root and no session names", async () => {
  const { dir, file } = scratch("b.png");
  // Deliberately not allowFileRoot()ed and not referenced by the session.
  const res = await call(request({ path: file, sessionId: SESSION }));
  assert.equal(res.status, 403);
  rmSync(dir, { recursive: true, force: true });
});

test("copies an image inside an allowed root and returns a file url", async () => {
  const { dir, file } = scratch("c.png", 64);
  allowFileRoot(dir, ADMIN);
  const res = await call(request({ path: file, sessionId: SESSION }));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.bytes, 64);
  assert.equal(data.deduped, false);
  assert.ok(data.url.startsWith("/api/files/"));
  assert.ok(data.url.endsWith("?type=read"));
  assert.ok(data.path.includes(join(".agent", "pi-web", "session-media", ADMIN)));

  const again = await call(request({ path: file, sessionId: SESSION }));
  assert.equal((await again.json()).deduped, true);
  rmSync(dir, { recursive: true, force: true });
});

test("reports missing and non-image sources with distinct statuses", async () => {
  const { dir, file } = scratch("d.txt");
  allowFileRoot(dir, ADMIN);
  assert.equal((await call(request({ path: file, sessionId: SESSION }))).status, 415);
  assert.equal((await call(request({ path: join(dir, "gone.png"), sessionId: SESSION }))).status, 404);
  rmSync(dir, { recursive: true, force: true });
});

test("a bad session id is a client error, not a copy", async () => {
  const { dir, file } = scratch("e.png");
  allowFileRoot(dir, ADMIN);
  const res = await call(request({ path: file, sessionId: "nope" }));
  assert.equal(res.status, 400);
  rmSync(dir, { recursive: true, force: true });
});
