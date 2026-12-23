import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { command, toggleSwarm, claim, transact, report } from './workspace-jobs.ts';
import { registryFile } from './swarm-registry.ts';

test('S1 API: no implicit registration, session/account boundary, opt-in, background delivery, cold start', async t => {
  const root = mkdtempSync(join(tmpdir(), 'v41-api-'));
  const sid = '01234567-1234-5678-9abc-0123456789ab';
  const admin = 'alice';
  const dir = join(root, admin, 'pi');
  const source = 'astra-3427843.A-413';
  const subdir = join(root, 'codes', admin, 'home', 'agentSMark-astra', 'media', 'prod413');
  for (const path of [dir, join(root, 'bob', 'pi'), subdir]) mkdirSync(path, { recursive: true });
  const prev = { ...process.env };
  Object.assign(process.env, { PI_WEB_SESSIONS_ROOT: root, PI_WEB_CODE_ZONES_ROOT: join(root, 'codes'), ANNOTATION_WORKSPACE_ROOT: root, PI_WEB_TICKET_SECRET: '', PI_WEB_TICKET_SECRET_FILE: '', PI_WEB_SWARM_S1: '1', NEXT_PUBLIC_SWARM_V41: '1' });
  const sent = globalThis.testV41Delivery = [];
  const hooks = registerHooks({ resolve(name, ctx, next) {
    if (name === './swarm-feedmail') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(`export async function sendSwarmNotice(login, notice){globalThis.testV41Delivery.push([login,notice]);return 'sent'}`) };
    if (name.startsWith('@/lib/')) return next(new URL(`./${name.slice(6)}.ts`, import.meta.url).href, ctx);
    if (name.startsWith('./') && !name.endsWith('.ts') && ctx.parentURL?.endsWith('.ts')) return next(name+'.ts', ctx);
    if (name.includes('workspace-runner') || name.includes('rpc-manager')) throw Error('observer imported dispatcher');
    return next(name, ctx);
  } });
  t.after(() => {
    hooks.deregister(); delete globalThis.testV41Delivery; delete globalThis.swarmV41;
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(prev, key)) delete process.env[key];
    Object.assign(process.env, prev); rmSync(root, { recursive: true, force: true });
  });
  const api = await import('../app/api/swarm/overview/route.ts');
  const supervisor = await import('./swarm-supervisor.ts');
  const request = (user, body, header = user) => {
    const method = body ? 'POST' : 'GET';
    return api[method](new Request('http://localhost/api/swarm/overview', { method, headers: {
      'content-type': 'application/json', cookie: `aoi_admin=${user}`, 'x-aoi-admin': header,
    }, body: body ? JSON.stringify(body) : undefined }));
  };
  const get = async (user = admin) => (await request(user)).json();
  const act = async body => (await request(admin, body)).status;
  assert.equal((await request('')).status, 404);
  assert.equal((await request('bob', null, admin)).status, 404);
  assert.deepEqual((await get()).groups, []);
  assert.equal(existsSync(join(root, admin, registryFile)), false);
  assert.equal(await act({ action: 'register', source, path: '/tmp' }), 400);
  assert.equal(await act({ action: 'register', source, sessionId: sid }), 400);
  const file = join(dir, `2026-01-01_${sid}.jsonl`);
  writeFileSync(file, '');
  toggleSwarm(file, sid, true);
  command(file, sid, { action:'create', key:'t', title:'group', tasks:['one','two'], concurrency:2 }, Date.now(), undefined, {context:'private excerpt'});
  const running = claim(file, sid), second = claim(file, sid);
  report(file,sid,second,{status:'failed'});
  const [group] = (await get()).groups;
  assert.equal(group.issues, 1);
  assert.equal(await act({ action:'ackGroup', key:group.key }), 200);
  assert.equal((await get()).unread, 0);
  assert.equal(transact(file, sid, jobs => jobs[0].tasks[0].lease.id), running.task.lease.id);
  const write = status => {
    const counts = { VERIFIED: 1, NEEDS_REVIEW: 1 };
    const items = { '1': 'VERIFIED', '33': 'NEEDS_REVIEW' };
    writeFileSync(join(subdir, 'progress.json'), JSON.stringify({ pid: 42, status, counts, items }));
    writeFileSync(join(subdir, 'health.json'), JSON.stringify({ pid: 42, lock_pid: 42, status, at: Date.now()/1000, alerts: [] }));
  };
  write('RUNNING');
  assert.equal(await act({ action: 'register', source, sessionId: sid }), 200);
  const { subscription: sub } = await get();
  assert.equal(sub.email, false); assert.equal(sub.sample.status, 'RUNNING');
  assert.equal((await get('bob')).subscription, undefined);
  assert.deepEqual((await get('bob')).groups, []);
  assert.equal((await request('bob',{ action: 'email', id: sub.id, enabled: true })).status, 409);
  assert.equal(await act({ action:'email', id:sub.id, enabled:true }), 200);
  assert.equal(await act({ action:'email', id:sub.id, enabled:true, login:'bob' }), 400);
  write('BLOCKED');
  // No client connected. Run the same worker invoked by the startup timer.
  await supervisor.pollAccount(root, admin);
  await supervisor.pollAccount(root, admin);
  assert.equal(sent.length, 1); assert.equal(sent[0][0], admin);
  const incident = (await get()).subscription.events[0];
  assert.equal(incident.mail,'sent');
  assert.equal(await act({ action:'ack', eventId:incident.id }), 200);
  assert.equal((await get()).unread, 0);
  write('FINISHED_WITH_REVIEW');
  const timers = t.mock.method(globalThis, 'setInterval', () => ({ unref(){} }));
  await supervisor.resumeSupervision(); await supervisor.resumeSupervision();
  assert.equal(timers.mock.callCount(), 1);
  assert.ok(globalThis.swarmV41.accounts.has(admin));
  for (let i=0; globalThis.swarmV41.ticking && i<100; i++) await new Promise(r=>setTimeout(r,5));
  assert.equal(sent.length, 2); assert.equal(sent[1][1].kind, 'review');
  assert.equal((await get()).subscription.sample.status, 'FINISHED_WITH_REVIEW');
  assert.equal(await act({ action:'unregister', id:sub.id }), 200);
  assert.equal(await supervisor.pollAccount(root,admin), false);
  assert.equal((await get()).subscription, undefined);
  process.env.NEXT_PUBLIC_SWARM_V41='0'; assert.equal((await request(admin)).status, 404);
});
