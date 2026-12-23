import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';

export type Notice = {
  kind: 'blocked' | 'finished' | 'review' | 'offline';
  verified: number;
  total: number;
};
type Delivery = 'sent' | 'failed' | 'uncertain';

const conclusions = {
  blocked: 'BLOCKED',
  finished: 'FINISHED',
  review: 'FINISHED_WITH_REVIEW',
  offline: 'MONITOR_OFFLINE',
} as const;

function reportFor(notice: Notice) {
  if (!notice || typeof notice !== 'object' || Array.isArray(notice) || Reflect.ownKeys(notice).length !== 3 ||
      !['kind', 'verified', 'total'].every(key => Object.hasOwn(notice, key))) return;
  const { kind, verified, total } = notice;
  if (typeof kind !== 'string' || !Object.hasOwn(conclusions, kind) ||
      !Number.isSafeInteger(verified) || !Number.isSafeInteger(total) || verified < 0 || verified > total) return;
  const status = conclusions[kind];
  const progress = total ? `${verified}/${total}` : '未知';
  const summary = `Swarm · 3427843.A · ${status}`;
  if (kind === 'blocked') return { template: 'job_failed', payload: { job: { name: summary, verified, total } } };
  // A review backlog is not an archive success.
  return { template: 'digest_daily', payload: {
    window: '批次状态变化', summary: [summary], sections: [{
      title: 'Swarm · 3427843.A', badge: status,
      rows: [{ k: '批次验收', v: progress, level: kind === 'finished' ? 'ok' : 'warn',
        note: kind === 'review' ? '批次结束，仍需复核' : kind === 'offline' ? '监控失联，请核实' : '批次已完成' }],
    }],
  } };
}

/** Server only: login must be the registered trigger from the supervisor, never a request field. */
export async function sendSwarmNotice(login: string, notice: Notice, testSpawn?: typeof spawn): Promise<Delivery> {
  const testing = !!process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test';
  if (testing ? typeof testSpawn !== 'function' : testSpawn !== undefined) return 'failed';
  if (typeof login !== 'string' || !/^[A-Za-z0-9\p{Script=Han}][A-Za-z0-9._\p{Script=Han}-]{0,31}$/u.test(login)) return 'failed';

  let dir: string | undefined;
  try {
    const report = reportFor(notice);
    if (!report) return 'failed';
    dir = await fs.mkdtemp('/tmp/swarm-notice-');
    const file = join(dir, 'report.json');
    // Only fixed statuses and aggregate counts are exposed to the mail UID.
    await fs.writeFile(file, JSON.stringify(report.payload), { flag: 'wx', mode: 0o600 });
    await fs.chmod(file, 0o644);
    await fs.chmod(dir, 0o711);
    const child = (testSpawn ?? spawn)('/usr/local/bin/feedmail-send', [
      'send', '--template', report.template, '--payload', file, '--to-login', login, '--trigger', login,
    ], {
      shell: false, stdio: 'ignore', timeout: 30_000, killSignal: 'SIGKILL', cwd: '/',
      // Disable the wrapper's automatic web and local session menu discovery.
      env: { NODE_ENV: 'production', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: '/dev/null', PI_WEB_PORT: '0', TMPDIR: dir },
    });
    return await new Promise<Delivery>(resolve => {
      child.once('error', () => resolve(child.pid === undefined ? 'failed' : 'uncertain'));
      child.once('close', (code, signal) => {
        // A lost wrapper doesn't imply that its SMTP subprocess stopped.
        if (child.killed || signal || code === null || code >= 128) resolve('uncertain');
        else resolve(code === 0 ? 'sent' : 'failed');
      });
    });
  } catch {
    return 'failed';
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
