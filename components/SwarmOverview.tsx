'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, Eye, EyeOff, Mail, Plus } from 'lucide-react';
import { adminFetchInit } from '@/lib/web-admin-client';
import type { Subscription } from '@/lib/swarm-registry';
import type { SwarmSummary } from '@/lib/swarm-snapshot';
import s from './SwarmOverview.module.css';

type Overview = {
  groups: (SwarmSummary & { key: string; seen: boolean })[];
  subscription?: Subscription;
  active: number; unread: number; partial: boolean; stale: boolean;
};
const endpoint = '/api/swarm/overview';
const labels: Record<string, string> = {
  RUNNING: '运行中', PREFLIGHT: '预检', RECOVERING: '核对断点', BLOCKED: '已阻断',
  HIGH_REJECTION: '近期退审率偏高', EXITED: '进程已退出', STALLED: '进度停滞',
  FINISHED_WITH_REVIEW: '批次结束，仍需复核', MONITOR_OFFLINE: '监控失联',
  UNKNOWN: '状态未知', STALE: '快照过期', PROOF_MISMATCH: '凭证不匹配',
  HEALTH_MISSING: '缺少健康快照', HEALTH_STALE: '健康快照过期', HEALTH_INVALID: '健康快照不一致',
  NEEDS_REVIEW: '退审', DENSE_REVIEW: '密集件待审', PENDING: '待处理', SEALED: '已封存',
  VISUAL: '视觉中', SENDING: '提交中', INVALID_OUTPUT: '输出异常', INCOMPLETE: '未完成',
  PID_MISMATCH: '进程不符', LOCK_UNKNOWN: '锁状态未知', PROGRESS_INVALID: '进度无效',
  PROGRESS_MISSING: '缺少进度', ITEM_STALLED: '单件停滞', ITEM_READ_ERROR: '单件读取失败',
  running: '派发中', paused: '已暂停', completed: '已回复', review: '待核对', cancelled: '已取消',
  pending: '邮件待确认', sent: '已发邮件', failed: '邮件失败', uncertain: '邮件结果不明',
};
const label = (code: string) => code.split(':').map(k => labels[k] ?? k).join(' · ');
const stamp = (ms: number) => new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });

export function useSwarmOverview(enabled: boolean, expanded: boolean, admin: string) {
  const [data, setData] = useState<Overview>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const active = useRef<{ controller: AbortController; writing: boolean } | null>(null);
  const load = useCallback(async (body?: object) => {
    if (!enabled || !admin || active.current?.writing) return;
    active.current?.controller.abort();
    const controller = new AbortController();
    active.current = { controller, writing: !!body };
    const timeout = setTimeout(() => controller.abort(), 10_000);
    if (body) { setBusy(true); setActionError(''); }
    try {
      const query = async (payload?: object) => {
        const response = await fetch(endpoint, adminFetchInit({
          signal: controller.signal, cache: 'no-store',
          ...(payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}),
        }));
        const result = await response.json();
        if (!response.ok) throw Error(result.error || '请求失败');
        return result;
      };
      if (body) await query(body);
      const next = await query();
      if (active.current?.controller !== controller) return;
      if (!Array.isArray(next.groups)) throw Error('任务状态不可用');
      setData(next); setError('');
    } catch (e) {
      if (active.current?.controller !== controller) return;
      if (!body) setData(undefined);
      (body ? setActionError : setError)(controller.signal.aborted ? '请求超时，请刷新核实' : e instanceof Error ? e.message : '请求失败');
    } finally {
      clearTimeout(timeout);
      if (active.current?.controller === controller) { active.current = null; setBusy(false); }
    }
  }, [admin, enabled]);
  useEffect(() => {
    setData(undefined); setBusy(false); setError(''); setActionError('');
    return () => { active.current?.controller.abort(); active.current = null; };
  }, [load]);
  useEffect(() => {
    if (!enabled || !admin) return;
    const tick = () => { if (!document.hidden && !active.current) void load(); };
    tick();
    const timer = setInterval(tick, expanded ? 6_000 : 30_000);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [load, expanded, enabled, admin]);
  const refresh = useCallback(() => { setActionError(''); void load(); }, [load]);
  return { data, error: actionError || error, refresh, busy, act: load };
}

export function SwarmOverview({ view, overview, sessionId, onOpen }: {
  view: 'all' | 'alerts'; overview: ReturnType<typeof useSwarmOverview>;
  sessionId?: string; onOpen: (id: string) => void;
}) {
  const { data, busy, act, error } = overview;
  const [confirm, setConfirm] = useState(false);
  if (!data) return <div className={s.list}><p className={s.note} role="status">{error || '正在读取任务…'}</p></div>;
  const sub = data.subscription, sample = sub?.sample;
  const events = sub?.events ?? [];
  const alerts = view === 'alerts';
  const groups = alerts ? data.groups.filter(g => g.issues) : data.groups;
  const queued = data.groups.reduce((n, g) => n + g.queued, 0);
  const go = (sid: string) => <button type="button" title="进入主会话" aria-label="进入主会话" onClick={() => onOpen(sid)}><ArrowUpRight size={16}/></button>;
  const ack = (body: object) => <button type="button" disabled={busy} onClick={() => void act(body)}><Check size={14}/>确认已读</button>;
  return <div className={s.list} aria-label={alerts ? '异常记录' : '全局任务'}>
    <div className={s.summary}><span>运行 <b>{data.active}</b></span><span>待派发 <b>{queued}</b></span><span>未读 <b>{data.unread}</b></span></div>
    {error && <p role="alert" className={s.note}>{error}</p>}
    {data.partial && <p className={s.note}>{data.stale ? '巡检超时，下方为上次快照' : '部分任务暂不可读'}</p>}
    {!alerts && (sub ? <section className={s.row}>
      <div className={s.line}><strong>3427843.A · 精细标注</strong><span className={s.muted}>S1 只读</span>{sub.sessionId && go(sub.sessionId)}</div>
      <div className={s.line}><span>{data.stale ? '监控失联' : label(sample?.status ?? 'UNKNOWN')}</span><span>批次验收 {sample?.counts.VERIFIED ?? 0}/{sample?.total ?? 413}</span></div>
      <progress aria-label="批次验收" value={sample?.counts.VERIFIED ?? 0} max={sample?.total || 413}/>
      <div className={s.muted}>{Object.entries(sample?.counts ?? {}).filter(([k, n]) => k !== 'VERIFIED' && n).map(([k, n]) => `${label(k)} ${n}`).join(' · ')}</div>
      {!!sample?.observedAt && <time>快照 {stamp(sample.observedAt)}</time>}
      <div className={s.actions}>
        <label><input type="checkbox" disabled={busy} checked={sub.email} onChange={e => void act({ action: 'email', id: sub.id, enabled: e.target.checked })}/><Mail size={14}/>异常及结束邮件</label>
        {!confirm ? <button type="button" onClick={() => setConfirm(true)}><EyeOff size={14}/>解除监督</button> : <>
          <button type="button" disabled={busy} className={s.warn} onClick={() => { setConfirm(false); void act({ action: 'unregister', id: sub.id }); }}>确认解除并清除提醒</button>
          <button type="button" onClick={() => setConfirm(false)}>取消</button></>}
      </div>
    </section> : <div className={s.row}>
      <div className={s.line}><strong>标注监督</strong><span className={s.muted}>S0 未开启</span></div>
      <div className={s.actions}><button type="button" disabled={busy} className={s.register} onClick={() => void act({ action: 'register', source: 'astra-3427843.A-413', sessionId })}><Plus size={15}/>注册精细标注批次 · S1 只读</button></div>
    </div>)}
    {alerts && events.map(e => <div key={e.id} className={s.row}>
      <div className={s.line}><strong className={!e.ended ? s.warn : s.muted}>{label(e.code)}</strong><small>{e.ended ? '已解除' : e.seen ? '已读' : '未读'}</small></div>
      <div className={s.muted}>3427843.A · {stamp(e.at)} {e.mail && ` · ${label(e.mail)}`}</div>
      {(!e.ended && !e.seen || sub?.sessionId) && <div className={s.actions}>{!e.ended && !e.seen && ack({ action: 'ack', eventId: e.id })}{sub?.sessionId && go(sub.sessionId)}</div>}
    </div>)}
    {groups.map(g => <div key={g.key} className={s.row}>
      <div className={s.line}><strong>{g.title}</strong><span>{label(g.status)}</span>{go(g.sessionId)}</div>
      <div className={s.muted}>首轮回复 {g.completed}/{g.total} · 运行 {g.running} · 排队 {g.queued}</div>
      {g.issues > 0 && <div className={s.actions}><span className={s.warn}>待核对 {g.issues}</span>{g.seen ? <small>已读</small> : alerts && ack({ action: 'ackGroup', key: g.key })}</div>}
    </div>)}
    {!groups.length && !(alerts && events.length) && <div className={s.empty}><Eye size={15}/> {alerts ? '暂无异常记录' : '暂无会话分工'}</div>}
  </div>;
}
