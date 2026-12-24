import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { claim, deferClaim, isWorkspaceJob, maxWorkspaceConcurrency, heartbeat, leaseMs, recover, report, suffix, transact, type Lease } from './workspace-jobs';
import { abortSubagent, startWorkspaceWorker } from './rpc-manager';
import { adminFromSessionFile, runWithWebAdmin, sessionsStoreRoot } from './web-admin-scope';

interface Pool {
  active: Map<string,{ job:string; stop:AbortController; child?:string }>;
  timers: Map<string,ReturnType<typeof setTimeout>>;
  initialized:Set<string>;
}
const host=globalThis as typeof globalThis & { __workspacePool?:Pool };
const pool:Pool=host.__workspacePool??={active:new Map(),timers:new Map(),initialized:new Set()};
export function initialize(file:string,sid:string){
  if(pool.initialized.has(file))return;
  if(existsSync(file+suffix)) recover(file,sid);
  pool.initialized.add(file);
}
export function stopJob(id:string){
  for(const a of pool.active.values()) if(a.job===id){
    a.stop.abort();
    if(a.child) void abortSubagent(a.child).catch(()=>undefined);
  }
}
function arm(file:string,sid:string,ms:number){
  clearTimeout(pool.timers.get(file));
  const timer=setTimeout(()=>{
    pool.timers.delete(file);
    try { pump(file,sid); } catch {console.error('[tasks] dispatch failed',sid);}
  },Math.max(0,Math.min(ms,2147000000)));
  timer.unref();pool.timers.set(file,timer);
}
export function wake(file:string,sid:string){ arm(file,sid,0); }
function pump(file:string,sid:string){
  if(!existsSync(file)||!existsSync(file+suffix))return;
  initialize(file,sid);
  for(let n=0;n<maxWorkspaceConcurrency;n++){
    const lease=claim(file,sid);
    if(!lease) break;
    void execute(file,sid,lease).catch(()=>console.error('[tasks] worker bookkeeping failed',sid));
  }
  const due=transact(file,sid,jobs=>{
    const now=Date.now();
    let next=Infinity;
    for(const j of jobs){
      if(j.status==='scheduled' && Date.parse(j.at!)>now) next=Math.min(next,Date.parse(j.at!));
      for(const t of j.tasks) if(t.status==='running' && t.lease) next=Math.min(next,t.lease.expiresAt);
    }
    return next;
  });
  if(Number.isFinite(due)) arm(file,sid,due-Date.now());
}
async function execute(file:string,sid:string,lease:Lease){
  const {task,jobId,title}=lease;
  const active:{job:string;stop:AbortController;child?:string}={job:jobId,stop:new AbortController()};
  pool.active.set(task.id,active);
  const pulse=setInterval(()=>{
    try {
      if(heartbeat(file,sid,lease)) return;
      active.stop.abort();
      if(active.child) void abortSubagent(active.child).catch(()=>undefined);
      wake(file,sid);
    } catch { console.error('[tasks] heartbeat failed',sid); }
  },leaseMs/3);
  pulse.unref();
  const deadline=setTimeout(()=>{
    active.stop.abort();
    if(active.child)void abortSubagent(active.child).catch(()=>undefined);
    try { report(file,sid,lease,{status:'interrupted',error:'Time limit reached; verify before retry'}); }
    catch { console.error('[tasks] timeout update failed',sid); }
    wake(file,sid);
  },30*60_000);deadline.unref();
  const cleanup=()=>{clearInterval(pulse);clearTimeout(deadline);};
  active.stop.signal.addEventListener('abort',cleanup,{once:true});
  try {
    let prompt=task.text;
    const {source}=lease;
    const a=task.assignment;
    let validate:((raw:string)=>Promise<string>)|undefined;
    if(source && a){
      const {adminCodeHome}=await import('./admin-workspaces');
      const {warehouseRoot,currentWebAdmin}=await import('./web-admin-scope');
      const {verifySource,promptFor,checkCandidate}=await import('./flywheel-candidates');
      const admin=currentWebAdmin();
      if(!admin || admin!==adminFromSessionFile(file))throw Error('会话归属不符');
      const home=adminCodeHome(admin),pool=warehouseRoot();
      await verifySource(source,a,home,pool);
      prompt=promptFor(source,a,pool);
      validate=async raw=>{await verifySource(source,a,home,pool);return checkCandidate(a,raw);};
    }
    if(active.stop.signal.aborted || (validate && !heartbeat(file,sid,lease))) return;
    const child=await startWorkspaceWorker(sid,file,prompt,a?a.role:title.slice(0,72),`task-${task.id}-${task.attempt}`,active.stop.signal,run=>{
      if(pool.active.get(task.id)!==active || active.stop.signal.aborted) return;
      if(run.status!=='queued' && run.status!=='running') return;
      // An observer failure must not break the subagent queue.
      try { report(file,sid,lease,{status:'running',sessionId:run.sessionId,phase:run.status}); }
      catch { console.error('[tasks] phase update failed',sid); }
    });
    active.child=child.run.sessionId;
    const phase=child.run.status;
    const live=report(file,sid,lease,{sessionId:active.child,status:'running',
      phase:phase==='queued'||phase==='running'?phase:undefined});
    if(!live || active.stop.signal.aborted){
      active.stop.abort();
      void abortSubagent(active.child).catch(()=>undefined);
    }
    const result=await child.completion;
    if(active.stop.signal.aborted) return;
    const output=validate&&result.status==='completed'?await validate(result.result??''):result.result?.slice(0,2000);
    report(file,sid,lease,{status:result.status==='completed'?'completed':'failed',
      result:output,error:result.error?.slice(0,400)});
  }catch(error){
    if (!active.child && error instanceof Error && /^Ultra (limit reached|token budget exhausted)/.test(error.message)) {
      deferClaim(file,sid,lease,error.message);
      return;
    }
    report(file,sid,lease,{status:active.stop.signal.aborted?'cancelled':'failed',error:String(error).slice(0,400)});
  }finally{
    cleanup();if(pool.active.get(task.id)===active)pool.active.delete(task.id);wake(file,sid);
  }
}
// One lab server. Restore only direct session siblings of this admin, never arbitrary paths.
export function resumeWorkspaceTasks(){
  const root=sessionsStoreRoot();
  if(!root||!existsSync(root))return;
  for(const dir of readdirSync(root,{withFileTypes:true})){
    if(!dir.isDirectory())continue;
    const base=join(root,dir.name,'pi');
    if(!existsSync(base))continue;
    for(const entry of readdirSync(base,{withFileTypes:true})){
      if(!entry.isFile()||!entry.name.endsWith('.jsonl'+suffix))continue;
      const file=join(base,entry.name.slice(0,-suffix.length));
      const admin=adminFromSessionFile(file);
      if(!admin||admin!==dir.name||!existsSync(file))continue;
      try{
        const db=new DatabaseSync(file+suffix,{readOnly:true});
        let sid:string;
        try {
          const state=db.prepare('SELECT sid,body FROM state WHERE id=1').get();
          if(!state || !JSON.parse(String(state.body)).some(isWorkspaceJob)) continue;
          sid=String(state.sid??'');
        } finally {db.close();}
        if(sid && entry.name.endsWith(`_${sid}.jsonl${suffix}`)) runWithWebAdmin(admin,()=>{initialize(file,sid);wake(file,sid);});
      }catch{console.error('[tasks] restore failed');}
    }
  }
}
