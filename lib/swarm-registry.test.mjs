import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeRegistry, readRegistry, recordSample, register, subscriptionFor, registryFile } from './swarm-registry.ts';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'swarm-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const admin of ['alice', 'bob']) mkdirSync(join(root, admin));
  const change = fn => changeRegistry(root, 'alice', fn);
  const read = () => readRegistry(root, 'alice').subscription;
  return { root, read, change };
}
const sample = (status = 'running', ...alerts) => ({ status, alerts, counts: { VERIFIED: 16 }, total: 413, available: true, observedAt: Date.now() });

test('account-local opt-in; no GET creation and no unrequested delivery', t => {
  const { root, read, change } = fixture(t);
  const db = join(root, 'alice', registryFile);
  assert.equal(read(), undefined); assert.equal(existsSync(db), false);
  change(d => register(d, sample('blocked', 'BLOCKED')));
  assert.equal(statSync(db).mode & 0o777, 0o600);
  assert.equal(read().email, false); assert.equal(read().events.length, 1);
  assert.equal(read().events[0].mail, undefined);
  assert.throws(() => change(d => register(d, sample())));
  assert.equal(readRegistry(root, 'bob').subscription, undefined);
  symlinkSync(db, join(root, 'bob', registryFile));
  assert.throws(() => readRegistry(root, 'bob'));
  assert.throws(() => readRegistry(root, '..'));
});

test('persistent acknowledgement is not recovery; a new episode gets a fresh id', t => {
  const { read, change } = fixture(t);
  change(d => register(d, sample('running', 'PROOF_MISMATCH')));
  const { id, events } = read();
  change(d => { subscriptionFor(d, id).events[0].seen = true; });
  change(d => recordSample(d.subscription, sample('running', 'PROOF_MISMATCH')));
  assert.equal(read().events.length, 1); assert.equal(read().events[0].seen, true);
  change(d => recordSample(d.subscription, sample('stale', 'HEALTH_STALE')));
  assert.equal(read().events.find(e => e.id === events[0].id).ended, undefined);
  change(d => recordSample(d.subscription, sample()));
  change(d => recordSample(d.subscription, sample('running', 'PROOF_MISMATCH')));
  assert.notEqual(read().events[0].id, events[0].id); assert.ok(!read().events[0].seen);
  change(d => { delete d.subscription; });
  change(d => register(d, sample()));
  assert.throws(() => change(d => { subscriptionFor(d, id).email = true; }));
  assert.equal(read().email, false);
});

test('a crash after claiming a notice stays uncertain across restart, no replay', t => {
  const { read, change } = fixture(t);
  change(d => register(d, sample()));
  change(d => { d.subscription.email = true; });
  const blocked = sample('blocked', 'BLOCKED', 'EXITED');
  const first = change(d => recordSample(d.subscription, blocked, 5000));
  assert.equal(first.notice.kind, 'blocked');
  assert.equal(change(d => recordSample(d.subscription, blocked, 160000)), undefined);
  assert.equal(read().events.find(e => e.id === first.eventId).mail, 'uncertain');
  const done = change(d => recordSample(d.subscription, sample('finished_with_review'), 170000));
  assert.deepEqual(done.notice, { kind: 'review', total: 413, verified: 16 });
  assert.equal(read().sample.status, 'FINISHED_WITH_REVIEW');
  assert.equal(change(d => recordSample(d.subscription, sample('finished_with_review'), 220000)), undefined);
});
