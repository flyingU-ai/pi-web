import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Observation } from './swarm-observer';
import type { Notice } from './swarm-feedmail';

export const source = 'astra-3427843.A-413';
export const registryFile = 'swarm-v41.sqlite';
export type AlertEvent = {
  id: string; code: string; at: number; ended?: number; seen?: boolean;
  mail?: 'pending' | 'sent' | 'failed' | 'uncertain';
};
export type Subscription = {
  id: string; sessionId?: string; since: number; email: boolean;
  sample?: Observation; checked?: number; events: AlertEvent[];
};
type State = { subscription?: Subscription; seen: string[] };
export class RegistryConflict extends Error {}

// This lives next to, never inside, the account's session directory. GET does not create it.
function storage(root: string, admin: string, write: boolean) {
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(admin) || admin === '.' || admin === '..') throw Error('Invalid account');
  const dir = join(root, admin);
  const path = join(dir, registryFile);
  if (!write && !existsSync(path)) return;
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== join(realpathSync(root), admin)) throw Error('Account unavailable');
  if (write && !existsSync(path)) closeSync(openSync(path, 'wx', 0o600));
  const st = lstatSync(path);
  if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077)) throw Error('Private storage unavailable');
  return new DatabaseSync(path, { readOnly: !write });
}
function state(db?: DatabaseSync): State {
  const row = db?.prepare('SELECT body FROM monitor WHERE id=1').get();
  return row ? JSON.parse(String(row.body)) : { seen: [] };
}
export function readRegistry(root: string, admin: string) {
  const db = storage(root, admin, false);
  try { return state(db); } finally { db?.close(); }
}
export function changeRegistry<T>(root: string, admin: string, fn: (doc: State) => T): T {
  const db = storage(root, admin, true)!;
  try {
    db.exec('PRAGMA busy_timeout=250; CREATE TABLE IF NOT EXISTS monitor(id INTEGER PRIMARY KEY, body TEXT NOT NULL); BEGIN IMMEDIATE');
    const doc = state(db);
    const before = JSON.stringify(doc);
    const result = fn(doc);
    const body = JSON.stringify(doc);
    if (before !== body) db.prepare('REPLACE INTO monitor VALUES(1,?)').run(body);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}
export function subscriptionFor(state: State, id: unknown) {
  if (!state.subscription || state.subscription.id !== id) throw new RegistryConflict('监督设置已更新，请刷新');
  return state.subscription;
}
export function register(state: State, sample: Observation, sessionId?: string) {
  if (state.subscription) throw new RegistryConflict('该任务已注册');
  if (!sample.available) throw new RegistryConflict('当前代码区没有可用的批次快照');
  const sub: Subscription = { id: randomUUID(), since: Date.now(), email: false, events: [], sessionId };
  recordSample(sub, sample);
  state.subscription = sub;
}

function noticeFor(code: string): Notice['kind'] | undefined {
  if (code === 'FINISHED_WITH_REVIEW') return 'review';
  if (code === 'BLOCKED' || code === 'EXITED' || code === 'STALLED') return 'blocked';
  if (code === 'MONITOR_OFFLINE') return 'offline';
}
// Claim before delivery. Even if the server dies, the same incident is never mailed twice.
export function recordSample(sub: Subscription, sample: Observation, now = Date.now()) {
  sample = { ...sample, status: sample.status.toUpperCase() };
  const codes = new Set(sample.alerts);
  const offline = !sample.available || ['STALE', 'UNKNOWN'].includes(sample.status);
  if (offline) codes.add('MONITOR_OFFLINE');
  if (['BLOCKED', 'FINISHED_WITH_REVIEW'].includes(sample.status)) codes.add(sample.status);
  for (const event of sub.events) {
    if (event.mail === 'pending' && now - event.at > 120_000) event.mail = 'uncertain';
    if (event.ended) continue;
    // A missing snapshot is not evidence that an existing incident resolved.
    if (!codes.delete(event.code) && !offline) event.ended = now;
  }
  let delivery: { eventId: string; notice: Notice } | undefined;
  for (const code of [...codes].sort()) {
    const event: AlertEvent = { id: randomUUID(), code, at: now };
    sub.events.unshift(event);
    const kind = noticeFor(code);
    if (!delivery && sub.email && kind) {
      event.mail = 'pending';
      delivery = { eventId: event.id, notice: { kind, verified: sample.counts.VERIFIED ?? 0, total: sample.total } };
    }
  }
  sub.events = sub.events.filter(e => !e.ended).concat(sub.events.filter(e => e.ended).slice(0, 60));
  sub.sample = sample;
  sub.checked = now;
  return delivery;
}
