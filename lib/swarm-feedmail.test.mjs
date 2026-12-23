import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import test from 'node:test';
import { sendSwarmNotice } from './swarm-feedmail.ts';

const login = 'Tester_1.dev';
const notice = { kind: 'review', verified: 3, total: 4 };
const dir = '/tmp/swarm-notice-mocked';

// No real files or processes. The sender also requires an explicit mock in node --test.
function fixture(t, outcome = { code: 0 }) {
  const mkdir = t.mock.method(fs, 'mkdtemp', async () => dir);
  const write = t.mock.method(fs, 'writeFile', async () => {});
  const chmod = t.mock.method(fs, 'chmod', async () => {});
  const rm = t.mock.method(fs, 'rm', async () => {});
  const spawn = t.mock.fn(() => {
    if (outcome.throws) throw new Error('private process error');
    const child = new EventEmitter();
    child.pid = outcome.startFailed ? undefined : 123;
    child.killed = !!outcome.killed;
    queueMicrotask(() => {
      if (outcome.error) child.emit('error', new Error('private transport error'));
      child.emit('close', outcome.code ?? null, outcome.signal ?? null);
    });
    return child;
  });
  return { mkdir, write, chmod, rm, spawn };
}

for (const [kind, conclusion] of Object.entries({
  blocked: 'BLOCKED', finished: 'FINISHED', review: 'FINISHED_WITH_REVIEW', offline: 'MONITOR_OFFLINE',
})) {
  test(`sends only ${conclusion} and counts through the fixed entry for one trigger`, async t => {
    const { mkdir, write, chmod, rm, spawn } = fixture(t);
    const total = kind === 'offline' ? 0 : 4;
    const verified = kind === 'finished' ? total : Math.min(3, total);
    assert.equal(await sendSwarmNotice(login, { kind, verified, total }, spawn), 'sent');
    assert.deepEqual(mkdir.mock.calls[0].arguments, ['/tmp/swarm-notice-']);
    const [path, json, flags] = write.mock.calls[0].arguments;
    assert.equal(path, `${dir}/report.json`);
    const payload = JSON.parse(json);
    if (kind === 'blocked') assert.deepEqual(payload.job, { name: `Swarm · 3427843.A · ${conclusion}`, verified, total });
    else {
      assert.equal(payload.sections[0].badge, conclusion);
      assert.equal(payload.sections[0].rows[0].v, total ? `${verified}/${total}` : '未知');
    }
    assert.deepEqual(flags, { flag: 'wx', mode: 0o600 });
    assert.deepEqual(chmod.mock.calls[0].arguments, [path, 0o644]);
    assert.deepEqual(chmod.mock.calls[1].arguments, [dir, 0o711]);
    assert.equal(spawn.mock.callCount(), 1);
    const [file, args, options] = spawn.mock.calls[0].arguments;
    assert.equal(file, '/usr/local/bin/feedmail-send');
    const template = kind === 'blocked' ? 'job_failed' : 'digest_daily';
    assert.deepEqual(args, ['send', '--template', template, '--payload', path, '--to-login', login, '--trigger', login]);
    assert.deepEqual(options, {
      shell: false, stdio: 'ignore', timeout: 30_000, killSignal: 'SIGKILL', cwd: '/',
      env: { NODE_ENV: 'production', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: '/dev/null', PI_WEB_PORT: '0', TMPDIR: dir },
    });
    assert.deepEqual(rm.mock.calls[0].arguments, [dir, { recursive: true, force: true }]);
  });
}

test('rejects recipient substitution, options, email addresses and multiple logins before I/O', async t => {
  const { mkdir, spawn } = fixture(t);
  for (const bad of [null, 1, [login], '', ' ', ' test', 'test\n', 'a\0b', 'a@invalid.test', 'a,b', 'a b',
    '--trigger', '{admin}', '{trigger}', '../test', 'a;id', '$(id)', 'x'.repeat(33)]) {
    assert.equal(await sendSwarmNotice(bad, notice, spawn), 'failed');
  }
  assert.equal(mkdir.mock.callCount(), 0);
  assert.equal(spawn.mock.callCount(), 0);
});

test('rejects unknown fields, inherited data, malformed counts and injected commands before I/O', async t => {
  const { mkdir, spawn } = fixture(t);
  for (const bad of [null, [], {}, Object.create(notice), { ...notice, kind: '__proto__' },
    { ...notice, kind: 'constructor' }, { ...notice, kind: ['review'] }, { ...notice, kind: '--attach' },
    ...['command', 'template', 'to', 'trigger', 'payload', 'html', 'path', 'attach', 'env', 'toJSON'].map(key => ({ ...notice, [key]: 'injected' })),
    ...[-1, 5, 1.5, '3', null, NaN, Infinity].map(verified => ({ ...notice, verified })),
    ...[-1, 1.5, '4', null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(total => ({ ...notice, total })),
  ]) assert.equal(await sendSwarmNotice(login, bad, spawn), 'failed');
  assert.equal(await sendSwarmNotice(login, notice, { command: 'injected', path: '/other' }), 'failed');
  assert.equal(mkdir.mock.callCount(), 0);
  assert.equal(spawn.mock.callCount(), 0);
});

for (const [label, outcome, expected] of [
  ['missing template or CLI rejection', { code: 2 }, 'failed'],
  ['spawn throws', { throws: true }, 'failed'],
  ['could not start', { error: true, startFailed: true }, 'failed'],
  ['error after start', { error: true }, 'uncertain'],
  ['timeout even if exit races with kill', { killed: true, code: 0 }, 'uncertain'],
  ['signal', { signal: 'SIGTERM' }, 'uncertain'],
  ['interrupted wrapper', { code: 130 }, 'uncertain'],
  ['missing exit status', {}, 'uncertain'],
]) {
  test(`${label}: ${expected}, cleans up without retry`, async t => {
    const { spawn, rm } = fixture(t, outcome);
    assert.equal(await sendSwarmNotice(login, notice, spawn), expected);
    assert.equal(spawn.mock.callCount(), 1);
    assert.equal(rm.mock.callCount(), 1);
  });
}

test('private file setup failure is contained and never launches a process', async t => {
  const { write, spawn, rm } = fixture(t);
  write.mock.mockImplementation(async () => { throw new Error('private file error'); });
  assert.equal(await sendSwarmNotice(login, notice, spawn), 'failed');
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(rm.mock.callCount(), 1);
});
