import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { NextRequest } from 'next/server.js';
import { runToolCall } from '@earendil-works/pi-agent-core';

const fixture = process.env.VISION_BRIDGE_FIXTURE;
test('signed cookie → Pi → ASGI → synthetic T2 → sealed ledger → L2 → revocation',
  { skip: !fixture, timeout: 45000 }, async (t) => {
    process.env.PI_WEB_TICKET_SECRET = 'isolated-pytest-fixture';
    process.env.PI_WEB_PASSWORD = '';
    const child = spawn(process.env.VISION_PYTHON || 'python', ['-B', fixture], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exit = new Promise(resolve => child.once('exit', resolve));
    t.after(() => { if (child.exitCode === null) child.kill(); });
    async function message(body) {
      if (body) child.stdin.write(JSON.stringify(body) + '\n');
      const line = await lines.next();
      assert.ok(!line.done);
      return JSON.parse(line.value);
    }
    const { ticket, task, sample } = await message();
    const jiti = createJiti(import.meta.url, { alias: { '@': fileURLToPath(new URL('../', import.meta.url)) }, fsCache: false });
    const { proxy } = await jiti.import('../proxy.ts');
    const { withWebAdmin } = await jiti.import('./web-admin-scope.ts');
    const { createVisionTaskExtension } = await jiti.import('./vision-task.ts');
    const exchange = proxy(new NextRequest(`http://localhost/?ticket=${ticket}&admin=flyingu`, { headers: { host: 'localhost' } }));
    const login = exchange.cookies.get('aoi_admin');
    assert.equal(login.httpOnly, true);
    const req = new NextRequest('http://localhost/api/agent/test', { headers: { host: 'localhost', cookie: `aoi_admin=${login.value}` } });
    const tools = [];
    createVisionTaskExtension(() => 'chat:bridge', () => 'flyingu')({ registerTool: tool => tools.push(tool) });
    t.mock.method(globalThis, 'fetch', async (url, { body, headers }) => {
      assert.equal(url, 'http://127.0.0.1:8800/api/annotation-workspace/vision-tasks');
      const answer = await message({ body: body.toString('utf8'), headers });
      return Response.json(answer.body, { status: answer.status });
    });
    const invoke = args => withWebAdmin(req, () => runToolCall({ type: 'toolCall', name: 'vision_task', id: 'call|1', arguments: args },
      { tools, context: { messages: [] }, assistantMessage: { role: 'assistant', content: [] } }));
    async function result(args) {
      const call = await invoke(args);
      assert.equal(call.isError, false, call.result.content[0].text);
      return JSON.parse(call.result.content[0].text);
    }
    const plan = await result({ action: 'plan', intent: 'execute', targets: [{ task_id: task, sample_ids: [sample] }], modes: ['blank'], workers: 6 });
    assert.equal(plan.state, 'PLANNED', JSON.stringify(plan));
    assert.equal(plan.summary.total, 1);
    const query = { action: 'status', run_id: plan.run_id };
    const manifest = await result({ ...query, action: 'manifest' });
    assert.equal(manifest.rows.length, 1);
    const status = await result(query);
    const wait = await result({ ...query, action: 'start', scope_sha256: status.summary.scope_sha256 });
    assert.equal(wait.state, 'WAITING_PARENT', JSON.stringify(wait));
    assert.equal(wait.summary.verified, 0);
    const inspected = await invoke({ ...query, action: 'inspect' });
    assert.equal(inspected.isError, false, inspected.result.content[0].text);
    const { key, version } = JSON.parse(inspected.result.content[0].text);
    assert.deepEqual(inspected.result.content.map(c => c.type), ['text', 'image', 'image']);
    const report = await result({ ...query, action: 'review', key, version, decision: 'pass', evidence: 'offline fixture only' });
    assert.equal(report.state, 'FINISHED', JSON.stringify(report));
    assert.equal((await result(query)).summary.verified, 1);
    assert.ok((await message({ rotate: true })).rotated);
    assert.ok((await invoke(query)).isError);
    assert.ok((await message({ done: true })).done);
    assert.equal(await exit, 0);
  });
