import type { BigIntStats } from 'node:fs';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export type SwarmSummary = {
  sessionId: string;
  id: string;
  title: string;
  status: string;
  created: number;
  total: number;
  completed: number;
  running: number;
  queued: number;
  issues: number;
};

type Snapshot = { groups: SwarmSummary[]; partial: boolean };
type Index = {
  stamp: string;
  expires: number;
  files: { name: string; sid: string }[];
  partial: boolean;
  stores: Map<string, { stamp: string; snapshot: Snapshot; retryAt: number }>;
};

const suffix = '.tasks.sqlite';
const maxStores = 512;
const maxStoreBytes = 32 * 1024 * 1024;
const maxBodyBytes = 8 * 1024 * 1024;
const indexes = new Map<string, Index>();
const pending = new Map<string, Promise<Snapshot>>();
const statuses = new Set(['scheduled', 'running', 'paused', 'completed', 'review', 'cancelled']);
const credential = /-----BEGIN .*PRIVATE KEY|\b(?:bearer|basic)\s+|(?:api[_ -]?key|token|password|secret|密钥|密码)["']?\s*[:=：]|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]+|:\/\/[^/\s]+@/i;

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && !value.includes('..') &&
    /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i.test(value) && !credential.test(value);
}

function fingerprint(s: BigIntStats) {
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

// Only direct siblings, as in resumeWorkspaceTasks. Never enumerate other accounts,
// descend into projects, or even stat a transcript without a task store.
async function indexDirectory(dir: string, stamp: string, previous?: Index): Promise<Index> {
  if (previous?.stamp === stamp && Date.now() < previous.expires) return previous;
  const files: Index['files'] = [];
  let partial = false;
  let entries = 0;
  for await (const entry of await opendir(dir, { bufferSize: 256 })) {
    if (++entries > 100_000) { partial = true; break; }
    const name = entry.name;
    if (!name.endsWith('.jsonl' + suffix)) continue;
    const stem = name.slice(0, -('.jsonl' + suffix).length);
    const split = stem.indexOf('_');
    const sid = stem.slice(split + 1);
    if (!entry.isFile() || split < 1 || !/^[a-z0-9][a-z0-9.-]*$/i.test(stem.slice(0, split)) ||
        stem.includes('..') || !validId(sid)) {
      partial = true;
      continue;
    }
    files.push({ name, sid });
  }
  files.sort((a, b) => a.name < b.name ? 1 : a.name > b.name ? -1 : 0);
  if (files.length > maxStores) { files.length = maxStores; partial = true; }
  const stores: Index['stores'] = new Map();
  for (const { name } of files) {
    const cached = previous?.stores.get(name);
    if (cached) stores.set(name, cached);
  }
  return { stamp, files, partial, stores, expires: Date.now() + 300_000 };
}

function summarize(sessionId: string, body: string): Snapshot {
  const jobs: unknown = JSON.parse(body);
  if (!Array.isArray(jobs) || jobs.length > 100) throw Error();
  const groups: SwarmSummary[] = [];
  let partial = false;
  let count = 0;
  for (const j of jobs) {
    if (!j || typeof j !== 'object' || Array.isArray(j)) { partial = true; continue; }
    if (!j.shared) continue;
    const { id, title, status, created, tasks } = j;
    if (typeof j.shared !== 'string' || j.shared.length > 16_000 || !j.shared.trim() ||
        !validId(id) || typeof title !== 'string' || title.length > 120 || !title.trim() ||
        !statuses.has(status) || !Number.isSafeInteger(created) || created < 0 ||
        !Array.isArray(tasks) || !tasks.length || tasks.length > 100 || count + tasks.length > 500) {
      partial = true;
      continue;
    }
    count += tasks.length;
    let completed = 0, running = 0, queued = 0, issues = 0;
    for (const t of tasks) {
      // SwarmControl counts a reserved slot waiting for resources as queued.
      if (t?.status === 'completed') completed++;
      else if (t?.status === 'running' && t.phase === 'running') running++;
      else if (t?.status === 'queued' || t?.status === 'running') queued++;
      else if (['failed', 'interrupted', 'cancelled'].includes(t?.status)) issues++;
      else partial = true;
    }
    const total = completed + running + queued + issues;
    if (total) groups.push({ sessionId, id, title: credential.test(title) ? '[redacted]' : title,
      status, created, total, completed, running, queued, issues });
  }
  return { groups, partial };
}

function readStore(file: string, sid: string): Snapshot {
  // readOnly alone can create WAL sidecars. Immutable opens neither a journal
  // nor shared memory; the caller rejects sidecars and checks for concurrent writes.
  const db = new DatabaseSync(`${pathToFileURL(file).href}?mode=ro&immutable=1`, { readOnly: true });
  try {
    if (db.location() !== file) throw Error();
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    // The writer uses state(id INTEGER PRIMARY KEY, sid TEXT, body TEXT).
    // Refuse views and generated columns before selecting the one indexed row.
    if (!db.prepare(`SELECT 1 FROM sqlite_schema WHERE name='state' AND type='table' AND rootpage>0`).get() ||
        !db.prepare(`SELECT 1 FROM pragma_table_xinfo('state') WHERE name='id' AND type='INTEGER' AND pk=1 AND hidden=0`).get() ||
        db.prepare(`SELECT 1 FROM pragma_table_xinfo('state') WHERE hidden<>0`).get()) throw Error();
    const row = db.prepare(`SELECT CASE WHEN typeof(sid)='text' AND octet_length(sid)<=128
      AND sid=? COLLATE BINARY AND typeof(body)='text' AND octet_length(body)<=?
      THEN body END AS body FROM state WHERE id=1`).get(sid, maxBodyBytes);
    if (!row) return { groups: [], partial: false }; // Enabled, no jobs yet.
    if (typeof row.body !== 'string') throw Error();
    return summarize(sid, row.body);
  } finally {
    db.close();
  }
}

async function regular(file: string) {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || Number(info.nlink) !== 1) throw Error();
  return info;
}

// Directory timestamps may not advance between rapid journal creation/removal.
// Check the indexed store's sidecars even before serving a cached summary.
async function requireAbsent(path: string) {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw Error();
}

async function scan(dir: string): Promise<Snapshot> {
  let root = await lstat(dir, { bigint: true });
  // On coarse clocks a directory and its next entry can get the same timestamp.
  // Let that tick finish before indexing a just-changed directory, even an empty one.
  const age = Date.now() - Number(root.ctimeMs);
  if (age >= 0 && age < 12) {
    await delay(12 - age);
    root = await lstat(dir, { bigint: true });
  }
  if (!root.isDirectory() || await realpath(dir) !== dir) throw Error();
  const index = await indexDirectory(dir, fingerprint(root), indexes.get(dir));
  indexes.delete(dir);
  indexes.set(dir, index);
  if (indexes.size > 16) indexes.delete(indexes.keys().next().value!);

  const groups: SwarmSummary[] = [];
  const seen = new Set<string>();
  let partial = index.partial;
  let reads = 0, bytes = 0;
  // Serialize the bounded synchronous SQLite steps, yielding to async metadata
  // I/O between them. A subsequent poll can fill the remaining cold entries.
  for (const { name, sid } of index.files) {
    const file = join(dir, name);
    try {
      const [info] = await Promise.all([
        regular(file), regular(file.slice(0, -suffix.length)),
        requireAbsent(file + '-journal'), requireAbsent(file + '-wal'), requireAbsent(file + '-shm'),
      ]);
      if (info.size < 512 || info.size > maxStoreBytes) throw Error();
      const stamp = fingerprint(info);
      let cached = index.stores.get(name);
      if (cached?.stamp !== stamp || cached.retryAt <= Date.now()) {
        if (reads >= 128 || bytes + Number(info.size) > 64 * 1024 * 1024) { partial = true; continue; }
        reads++;
        bytes += Number(info.size);
        let snapshot: Snapshot;
        try { snapshot = readStore(file, sid); }
        catch { snapshot = { groups: [], partial: true }; }
        if (fingerprint(await regular(file)) !== stamp) throw Error();
        // Unchanged broken files must not consume every poll's read budget.
        cached = { stamp, snapshot, retryAt: snapshot.partial ? Date.now() + 30_000 : Infinity };
        index.stores.set(name, cached);
      }
      partial ||= cached.snapshot.partial;
      for (const group of cached.snapshot.groups) {
        const key = `${group.sessionId}:${group.id}`;
        if (seen.has(key)) { partial = true; continue; }
        seen.add(key);
        groups.push(group);
      }
    } catch {
      index.stores.delete(name);
      partial = true;
    }
  }
  const end = await lstat(dir, { bigint: true });
  if (root.dev !== end.dev || root.ino !== end.ino || await realpath(dir) !== dir) throw Error();
  if (index.stamp !== fingerprint(end)) partial = true;
  groups.sort((a, b) => b.created - a.created);
  return { groups, partial };
}

/** dir is the trusted current account's pi directory, never a request parameter. */
export async function swarmSnapshot(dir: string): Promise<{ groups: SwarmSummary[]; partial: boolean }> {
  if (!dir || !isAbsolute(dir)) return { groups: [], partial: true };
  const key = resolve(dir);
  let request = pending.get(key);
  if (!request) {
    request = scan(key).catch(error => ({ groups: [], partial: error?.code !== 'ENOENT' }))
      .finally(() => pending.delete(key));
    pending.set(key, request);
  }
  const { groups, partial } = await request;
  return { groups: groups.map(group => ({ ...group })), partial };
}
