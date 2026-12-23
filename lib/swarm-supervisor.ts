import { readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { adminCodeHome } from './admin-workspaces';
import { isBlockedAdminLeaf } from './admin-leaf';
import { sessionsStoreRoot, sanitizeWebAdmin } from './web-admin-scope';
import { changeRegistry, readRegistry, recordSample, registryFile } from './swarm-registry';
import { observe413 } from './swarm-observer';
import { sendSwarmNotice } from './swarm-feedmail';

const host = globalThis as typeof globalThis & { swarmV41?: { accounts: Set<string>; ticking: boolean } };
export function supervisorEnabled() {
  return process.env.NEXT_PUBLIC_SWARM_V41 !== '0' && process.env.PI_WEB_SWARM_S1 !== '0'
    && !!process.env.PI_WEB_SESSIONS_ROOT;
}
export function monitorAccount(admin: string) {
  host.swarmV41?.accounts.add(admin);
}
export async function pollAccount(root: string, admin: string) {
  const previous = readRegistry(root, admin).subscription;
  if (!previous) return false;
  const sample = await observe413(adminCodeHome(admin));
  const delivery = changeRegistry(root, admin, doc => {
    const sub = doc.subscription;
    if (sub?.id !== previous.id) return;
    return recordSample(sub, sample);
  });
  if (delivery) {
    const result = await sendSwarmNotice(admin, delivery.notice).catch(() => 'uncertain' as const);
    changeRegistry(root, admin, doc => {
      const event = doc.subscription?.events.find(e => e.id === delivery.eventId);
      if (event) event.mail = result;
    });
  }
  return true;
}
// One lab host. Rehydrate opt-ins only, never enumerate session files or discover jobs in code homes.
export async function resumeSupervision() {
  if (!supervisorEnabled() || host.swarmV41) return;
  const root = sessionsStoreRoot();
  const runtime = { accounts: new Set<string>(), ticking: false };
  host.swarmV41 = runtime;
  const tick = async () => {
    if (runtime.ticking) return;
    runtime.ticking = true;
    try {
      for (const admin of runtime.accounts) {
        try {
          if (!await pollAccount(root, admin)) runtime.accounts.delete(admin);
        } catch { console.error('[swarm] observer unavailable'); }
      }
    } finally { runtime.ticking = false; }
  };
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name === sanitizeWebAdmin(entry.name) && !isBlockedAdminLeaf(entry.name)
          && existsSync(join(root, entry.name, registryFile))) runtime.accounts.add(entry.name);
    }
  } finally {
    setInterval(() => void tick(), 15_000).unref();
    void tick();
  }
}
