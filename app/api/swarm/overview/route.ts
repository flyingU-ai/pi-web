import { currentWebAdmin, sessionsStoreRoot, scopedSessionsDir, withWebAdmin } from '@/lib/web-admin-scope';
import { adminCodeHome } from '@/lib/admin-workspaces';
import { swarmSnapshot } from '@/lib/swarm-snapshot';
import { observe413 } from '@/lib/swarm-observer';
import { changeRegistry, readRegistry, register, RegistryConflict, source, subscriptionFor } from '@/lib/swarm-registry';
import { monitorAccount, supervisorEnabled } from '@/lib/swarm-supervisor';
import { readdir } from 'node:fs/promises';

export const dynamic = 'force-dynamic';
const json = (value: object, status = 200) => Response.json(value, {
  status, headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie' },
});
const bad = () => json({ error: '不支持的监督操作' }, 400);

async function handle(req: Request) {
  return withWebAdmin(req, async () => {
    const admin = currentWebAdmin();
    if (!admin || !supervisorEnabled()) return json({ error: '监督不可用' }, 404);
    const root = sessionsStoreRoot(), dir = scopedSessionsDir(admin);
    try {
      if (req.method === 'POST') {
        if (req.headers.get('content-type')?.split(';')[0] !== 'application/json') return bad();
        const raw = await req.text();
        if (raw.length > 1024) return bad();
        const body = JSON.parse(raw);
        if (!body || typeof body.action !== 'string') return bad();
        const only = (...allowed: string[]) => Object.keys(body).every(k => k === 'action' || allowed.includes(k));
        if (body.action === 'register' && body.source === source && only('source', 'sessionId')) {
          const sid = body.sessionId;
          if (sid !== undefined && (typeof sid !== 'string' || !/^[a-f0-9-]{32,36}$/i.test(sid) ||
            !(await readdir(dir, { withFileTypes: true })).some(f => f.isFile() && f.name.endsWith(`_${sid}.jsonl`)))) return bad();
          const sample = await observe413(adminCodeHome(admin));
          changeRegistry(root, admin, doc => register(doc, sample, sid));
          monitorAccount(admin);
        } else if (body.action === 'unregister' && only('id')) {
          changeRegistry(root, admin, doc => { subscriptionFor(doc, body.id); delete doc.subscription; });
        } else if (body.action === 'email' && typeof body.enabled === 'boolean' && only('id', 'enabled')) {
          changeRegistry(root, admin, doc => { subscriptionFor(doc, body.id).email = body.enabled; });
        } else if (body.action === 'ack' && typeof body.eventId === 'string' && only('eventId')) {
          changeRegistry(root, admin, doc => {
            const event = doc.subscription?.events.find(e => e.id === body.eventId);
            if (!event) throw new RegistryConflict('事件已过期');
            event.seen = true;
          });
        } else if (body.action === 'ackGroup' && only('key')) {
          const { groups } = await swarmSnapshot(dir);
          if (!groups.some(g => g.issues && `${g.sessionId}:${g.id}:${g.issues}` === body.key)) return bad();
          changeRegistry(root, admin, doc => { doc.seen = [...new Set([body.key, ...doc.seen])].slice(0, 256); });
        } else return bad();
        return json({ ok: true });
      }
      const { groups, partial } = await swarmSnapshot(dir);
      const { subscription, seen } = readRegistry(root, admin);
      const rows = groups.map(g => {
        const key = `${g.sessionId}:${g.id}:${g.issues}`;
        return { ...g, key, seen: seen.includes(key) };
      });
      const status = subscription?.sample?.status;
      const stale = !!subscription && Date.now() - (subscription.checked ?? 0) > 60_000;
      const active = rows.filter(g => g.status === 'running').length + Number(!stale && ['RUNNING', 'PREFLIGHT', 'RECOVERING'].includes(status ?? ''));
      const unread = rows.filter(g => g.issues && !g.seen).length + (subscription?.events.filter(e => !e.seen && !e.ended).length ?? 0);
      return json({ version: '4.1', groups: rows, subscription, unread, active, partial: partial || stale, stale });
    } catch (err) {
      if (err instanceof RegistryConflict) return json({ error: err.message }, 409);
      if (err instanceof SyntaxError && req.method === 'POST') return bad();
      return json({ error: '无法读取任务状态，请稍后刷新' }, 503);
    }
  });
}
export { handle as GET, handle as POST };
