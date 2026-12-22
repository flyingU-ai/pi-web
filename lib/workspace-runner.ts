import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { claim, deferClaim, swarmCapacity, startSwarmClaim, heartbeat, leaseMs, recover, report, suffix, transact, type Lease } from './workspace-jobs';
import { abortSubagent, startWorkspaceWorker } from './rpc-manager';
import { currentWebAdmin,adminFromSessionFile, runWithWebAdmin, sessionsStoreRoot } from './web-admin-scope';

import {SubagentQueue} from './subagent-queue';
import {subagentTarget} from './subagent-scheduler';
import {getRpcSession} from './rpc-manager';
const globalQueue=globalThis as typeof globalThis & {swarmChats?:SubagentQueue<void>};
const chats=globalQueue.swarmChats??=new SubagentQueue<void>();
function swarmTarget(sid:string){
  const model=getRpcSession(sid)?.inner.model??undefined;
  // subagentTarget reads only these two fields; keep Ultra's defaults untouched.
  const limits={maxConcurrent:swarmCapacity(),localMaxConcurrent:1};
  return subagentTarget(model,limits as import('./ultra-mode').UltraLimits);
}
export function swarmMaxConcurrency(sid:string){return swarmTarget(sid).limit??swarmCapacity();}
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
  const max=swarmMaxConcurrency(sid);
  for(let n=0;n<Math.max(3,max);n++){
    const lease=claim(file,sid,undefined,max);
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
    if(lease.shared){
      const parent=getRpcSession(sid);
      if(!parent?.isAlive()||parent.sessionFile!==file||adminFromSessionFile(file)!==currentWebAdmin()){
        deferClaim(file,sid,lease,'请打开主会话再继续');return;
      }
      const admin=currentWebAdmin();
      const target=swarmTarget(sid);
      const item=chats.enqueue(sid,target.limit,()=>runWithWebAdmin(admin,async()=>{
        const {launchChild}=await import('./swarm-child');
        if(active.stop.signal.aborted||!startSwarmClaim(file,sid,lease))return;
        const prompt=`${lease.shared}\n\n本会话仅处理以下分工，不再派生子会话。范围冲突或涉及未授权写入时停下询问。\n${task.text}`;
        const result=await launchChild(sid,prompt,task.text.slice(0,72),id=>{
          if(!report(file,sid,lease,{status:'running',phase:'running',sessionId:id}))throw Error('租约已失效');
        });
        report(file,sid,lease,{status:'completed',sessionId:result.id,result:result.summary.slice(0,1200)});
      }),()=>{},undefined,target);
      active.stop.signal.addEventListener('abort',()=>item.cancel(),{once:true});
      await item.promise;return;
    }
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
        try{sid=String(db.prepare('SELECT sid FROM state WHERE id=1').get()?.sid??'');}finally{db.close();}
        if(sid && entry.name.endsWith(`_${sid}.jsonl${suffix}`)) runWithWebAdmin(admin,()=>{initialize(file,sid);wake(file,sid);});
      }catch{console.error('[tasks] restore failed');}
    }
  }
}
