import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { swarmSnapshot } from './swarm-snapshot.ts';

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'snapshot #%-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const account = name => {
    const dir = join(root, name, 'pi');
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { root, alice: account('alice'), bob: account('bob') };
}

function job(overrides = {}) {
  return { id: 'group', title: 'Review', status: 'running', created: 10, shared: 'private context',
    tasks: [{ status: 'queued', text: 'private target' }], ...overrides };
}

function store(dir, sid, jobs = [job()], name = sid) {
  const session = join(dir, `2026-01-01T00-00-00-000Z_${name}.jsonl`);
  writeFileSync(session, 'not a header: private transcript');
  const file = session + '.tasks.sqlite';
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA synchronous=OFF; CREATE TABLE state(id INTEGER PRIMARY KEY,sid TEXT,body TEXT)');
    if (jobs !== null) db.prepare('INSERT INTO state VALUES(1,?,?)').run(sid,
      typeof jobs === 'string' ? jobs : JSON.stringify(jobs));
  } finally { db.close(); }
  return { session, file };
}

test('two accounts with the same ids: only shared jobs, newest first, summary fields only', async t => {
  const { alice, bob } = fixture(t);
  const sid = '12345678-1234-1234-1234-123456789abc';
  store(alice, sid, [job({ shared: undefined, title: 'private normal job' }), job({
    token: 'private token', tasks: [
      { status: 'completed', result: 'private answer', sessionId: 'private child' },
      { status: 'running', phase: 'running', text: 'private task' },
      { status: 'running', phase: 'starting' }, { status: 'running', phase: 'queued' },
      { status: 'queued' }, { status: 'failed', error: 'private error' },
      { status: 'interrupted' }, { status: 'cancelled' },
    ],
  })]);
  const legacy = 'a'.repeat(32);
  store(alice, legacy, [job({ created: 22, title: 'Bearer private', status: 'paused' })]);
  store(alice, 'empty', null);
  store(bob, sid, [job({ title: 'Bob only' })]);
  const [a, b, again] = await Promise.all([swarmSnapshot(alice), swarmSnapshot(bob), swarmSnapshot(alice)]);
  assert.deepEqual(a, { partial: false, groups: [
    { sessionId: legacy, id: 'group', title: '[redacted]', status: 'paused', created: 22,
      total: 1, completed: 0, running: 0, queued: 1, issues: 0 },
    { sessionId: sid, id: 'group', title: 'Review', status: 'running', created: 10,
      total: 8, completed: 1, running: 1, queued: 3, issues: 3 },
  ] });
  assert.equal(b.partial, false);
  assert.deepEqual(b.groups.map(g => g.title), ['Bob only']);
  a.groups[0].title = 'mutated';
  assert.equal(again.groups[0].title, '[redacted]');
  assert.deepEqual(await swarmSnapshot(alice), again);
});

test('cold restart only observes persisted state; no recovery, writes, sidecars or transcript reads', async t => {
  const { alice } = fixture(t);
  const { session, file } = store(alice, 'parent', [job({ tasks: [
    { status: 'running', phase: 'running', lease: { id: 'expired', expiresAt: 1 } },
  ] })]);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL');
  db.close();
  utimesSync(session, 0, 0);
  const before = () => {
    const { mtimeNs, ctimeNs } = statSync(file, { bigint: true });
    return { names: readdirSync(alice), bytes: readFileSync(file), mtimeNs, ctimeNs,
      sessionAccess: statSync(session).atimeMs };
  };
  const original = before();
  const first = await swarmSnapshot(alice);
  assert.equal(first.partial, false);
  assert.equal(first.groups[0].running, 1);
  const moduleUrl = new URL('./swarm-snapshot.ts', import.meta.url);
  const restarted = execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    `import { swarmSnapshot } from ${JSON.stringify(moduleUrl.href)};
     console.log(JSON.stringify(await swarmSnapshot(process.argv[1])))`, alice], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(restarted), first);
  assert.deepEqual(before(), original);
});

test('missing and unsafe siblings, mismatched sid and links never cross the account boundary', async t => {
  const { root, alice, bob } = fixture(t);
  const other = store(bob, 'other', [job({ title: 'Bob only' })]);
  const nested = join(alice, 'nested');
  mkdirSync(nested);
  store(nested, 'nested');
  symlinkSync(bob, join(alice, 'linked-dir'), 'dir');
  assert.deepEqual(await swarmSnapshot(alice), { groups: [], partial: false });
  const missing = join(root, 'new-user', 'pi');
  assert.deepEqual(await swarmSnapshot(missing), { groups: [], partial: false });
  assert.throws(() => statSync(missing), { code: 'ENOENT' });
  symlinkSync(join(root, 'bob'), join(root, 'alias'), 'dir');
  for (const path of [join(alice, 'linked-dir'), join(root, 'alias', 'pi')]) {
    assert.deepEqual(await swarmSnapshot(path), { groups: [], partial: true });
  }
  const parent = store(alice, 'parent');
  assert.equal((await swarmSnapshot(alice)).groups.length, 1);
  unlinkSync(parent.session);
  symlinkSync(other.session, parent.session);
  const dbLink = store(alice, 'other');
  unlinkSync(dbLink.file);
  symlinkSync(other.file, dbLink.file);
  const hard = store(alice, 'hard');
  unlinkSync(hard.file);
  linkSync(other.file, hard.file);
  const directory = store(alice, 'directory');
  unlinkSync(directory.session);
  mkdirSync(directory.session);
  unlinkSync(store(alice, 'gone').session);
  store(alice, 'wrong', [job()], 'notwrong');
  store(alice, '../bad', [job()], 'bad');
  store(alice, 'name', [job()], 'unsafe name');
  assert.deepEqual(await swarmSnapshot(alice), { groups: [], partial: true });
});

test('isolates malformed rows, oversized data and corrupt databases; surviving groups remain available', async t => {
  const { alice } = fixture(t);
  store(alice, 'good', [null, job({ id: 'bad', status: 'private invalid' }), job({ tasks: 'private' }),
    job({ tasks: [null, { status: 'completed' }] })]);
  store(alice, 'broken', '{"private":');
  store(alice, 'object', '{}');
  writeFileSync(store(alice, 'garbage').file, Buffer.alloc(2048, 'x'));
  truncateSync(store(alice, 'large').file, 64 * 1024 * 1024);
  store(alice, 'body', JSON.stringify([job()]) + ' '.repeat(8 * 1024 * 1024));
  const bad = new DatabaseSync(store(alice, 'view').file);
  bad.exec("ALTER TABLE state RENAME TO original; CREATE VIEW state AS SELECT * FROM original");
  bad.close();
  const result = await swarmSnapshot(alice);
  assert.deepEqual(result, { partial: true, groups: [
    { sessionId: 'good', id: 'group', title: 'Review', status: 'running', created: 10,
      total: 1, completed: 1, running: 0, queued: 0, issues: 0 },
  ] });
});

test('does not observe uncommitted data or reuse cached groups during a write', async t => {
  const { alice } = fixture(t);
  const { file } = store(alice, 'parent');
  const clean = await swarmSnapshot(alice);
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('UPDATE state SET body=?').run(JSON.stringify([job({ title: 'pending' })]));
    assert.deepEqual(await swarmSnapshot(alice), { groups: [], partial: true });
    db.exec('ROLLBACK');
    assert.deepEqual(await swarmSnapshot(alice), clean);
  } finally { db.close(); }
});

test('large history: coalesces callers, indexes names once and reads only changed stores', async t => {
  const { alice } = fixture(t);
  for (let i = 0; i < 2500; i++) writeFileSync(join(alice, `history_${i}.jsonl`), '');
  const { file } = store(alice, 'parent');
  const openDir = t.mock.method(fs, 'opendir');
  const stat = t.mock.method(fs, 'lstat');
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const reads = () => prepare.mock.calls.filter(c => /FROM state WHERE id=1/i.test(c.arguments[0])).length;
  const results = await Promise.all(Array.from({ length: 16 }, () => swarmSnapshot(alice)));
  assert.ok(results.every(s => !s.partial && s.groups.length === 1));
  assert.deepEqual(await swarmSnapshot(alice), results[0]);
  assert.equal(openDir.mock.callCount(), 1);
  assert.equal(reads(), 1);
  assert.ok(!stat.mock.calls.some(c => c.arguments[0].includes('history_')));
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=MEMORY'); // in-place change, no directory entry update
  db.prepare('UPDATE state SET body=?').run(JSON.stringify([job({ title: 'Edited' })]));
  db.close();
  assert.equal((await swarmSnapshot(alice)).groups[0].title, 'Edited');
  assert.equal(openDir.mock.callCount(), 1);
  assert.equal(reads(), 2);
  store(alice, 'second');
  assert.equal((await swarmSnapshot(alice)).groups.length, 2);
  assert.equal(openDir.mock.callCount(), 2);
  assert.equal(reads(), 3);
  unlinkSync(file);
  assert.deepEqual((await swarmSnapshot(alice)).groups.map(g => g.sessionId), ['second']);
});

test('caps cold reads, yields between stores, and fills remaining entries on the next poll', async t => {
  const { alice } = fixture(t);
  for (let i = 0; i < 135; i++) store(alice, `s${i}`);
  let ticks = 0;
  const pulse = setInterval(() => ticks++, 1);
  t.after(() => clearInterval(pulse));
  const first = await swarmSnapshot(alice);
  assert.equal(first.partial, true);
  assert.equal(first.groups.length, 128);
  assert.ok(ticks > 1);
  const next = await swarmSnapshot(alice);
  assert.equal(next.partial, false);
  assert.equal(next.groups.length, 135);
});

test('unchanged corrupt stores cannot starve valid entries, and repairs invalidate failures', async t => {
  const { alice } = fixture(t);
  store(alice, 'a');
  for (let i = 0; i < 128; i++) {
    const session = join(alice, `2026-01-01_z${i}.jsonl`);
    writeFileSync(session, '');
    writeFileSync(session + '.tasks.sqlite', Buffer.alloc(1024, 'x'));
  }
  assert.deepEqual(await swarmSnapshot(alice), { groups: [], partial: true });
  const second = await swarmSnapshot(alice);
  assert.equal(second.partial, true);
  assert.deepEqual(second.groups.map(g => g.sessionId), ['a']);
  const repaired = join(alice, '2026-01-01_z0.jsonl.tasks.sqlite');
  truncateSync(repaired, 0);
  const db = new DatabaseSync(repaired);
  try {
    db.exec('CREATE TABLE state(id INTEGER PRIMARY KEY,sid TEXT,body TEXT)');
    db.prepare('INSERT INTO state VALUES(1,?,?)').run('z0', JSON.stringify([job()]));
  } finally { db.close(); }
  assert.deepEqual((await swarmSnapshot(alice)).groups.map(g => g.sessionId).sort(), ['a', 'z0']);
});
