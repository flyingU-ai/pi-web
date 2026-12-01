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
const { DELETE, GET, POST } = await jiti.import("./route.ts");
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

test("copies an image inside an allowed root and returns a servable url", async () => {
  const { dir, file } = scratch("c.png", 64);
  allowFileRoot(dir, ADMIN);
  const res = await call(request({ path: file, sessionId: SESSION }));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.bytes, 64);
  assert.equal(data.deduped, false);
  // Served by this route, not `/api/files`: the copy sits beside the session
  // store, which is not a browsable root.
  assert.ok(data.url.startsWith("/api/session-media?path="));
  assert.equal(data.url, `/api/session-media?path=${encodeURIComponent(data.path)}`);
  assert.ok(data.path.includes(join(ADMIN, "pi-media", SESSION)));
  assert.equal(data.path.includes(join(".agent", "pi-web")), false);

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

const get = (query) => GET(new Request(`http://localhost/api/session-media?${query}`, {
  headers: { host: "localhost", cookie: `aoi_admin=${ADMIN}` },
}));

test("serves the copy it just made, and refuses to read anything else", async () => {
  const { dir, file } = scratch("serve.png", 48);
  allowFileRoot(dir, ADMIN);
  const saved = await (await call(request({ path: file, sessionId: SESSION }))).json();

  const res = await get(`path=${encodeURIComponent(saved.path)}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.match(res.headers.get("cache-control"), /immutable/);
  assert.equal((await res.arrayBuffer()).byteLength, 48);

  // The only readable paths are inside this admin's own media folder.
  assert.equal((await get(`path=${encodeURIComponent("/etc/passwd")}`)).status, 403);
  // `pi-media/<session>/../../..` leaves the media root entirely.
  assert.equal((await get(`path=${encodeURIComponent(join(saved.path, "..", "..", "..", "x.png"))}`)).status, 403);
  assert.equal((await get(`path=${encodeURIComponent(saved.path.replace(ADMIN, "other-admin"))}`)).status, 403);
  assert.equal((await get("path=")).status, 403);
  // The session folder itself is inside the root but is not a file.
  assert.equal((await get(`path=${encodeURIComponent(join(saved.path, ".."))}`)).status, 400);

  // A missing file inside the folder is a 404, not a 403.
  assert.equal((await get(`path=${encodeURIComponent(`${join(saved.path, "..")}/gone-xyz.png`)}`)).status, 404);
  rmSync(dir, { recursive: true, force: true });
});

test("deleting a session drops its media and stops serving it", async () => {
  const { dir, file } = scratch("drop.png", 24);
  allowFileRoot(dir, ADMIN);
  const saved = await (await call(request({ path: file, sessionId: SESSION }))).json();

  const del = await DELETE(new Request(`http://localhost/api/session-media?sessionId=${SESSION}`, {
    method: "DELETE",
    headers: { host: "localhost", cookie: `aoi_admin=${ADMIN}` },
  }));
  assert.equal(del.status, 200);
  assert.equal((await del.json()).removed, 1);
  assert.equal((await get(`path=${encodeURIComponent(saved.path)}`)).status, 404);

  // A second delete finds nothing; a request with no id is a client error.
  assert.equal((await DELETE(new Request(`http://localhost/api/session-media?sessionId=${SESSION}`, {
    method: "DELETE",
    headers: { host: "localhost", cookie: `aoi_admin=${ADMIN}` },
  }))).status, 200);
  assert.equal((await DELETE(new Request("http://localhost/api/session-media", {
    method: "DELETE",
    headers: { host: "localhost", cookie: `aoi_admin=${ADMIN}` },
  }))).status, 400);
  rmSync(dir, { recursive: true, force: true });
});
