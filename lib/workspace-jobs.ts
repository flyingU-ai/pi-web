import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync, openSync, closeSync } from 'node:fs';

import type { Assignment, Source } from './flywheel-candidates';
export interface Task {
  assignment?:Assignment;
  id:string; text:string; status:'queued'|'running'|'completed'|'failed'|'interrupted'|'cancelled';
  phase?:'starting'|'queued'|'running';
  lease?:{id:string;heartbeatAt:number;expiresAt:number};
  attempt:number; sessionId?:string; result?:string; error?:string; started?:number; finished?:number;
}
export interface Job {
  source?:Source;
  shared?:string;trial?:boolean;
  id:string; title:string; concurrency:number; at?:string; created:number;
  status:'scheduled'|'running'|'paused'|'completed'|'review'|'cancelled'; tasks:Task[];
}
export type Command = {action:string; key?:string; title?:string; jobId?:string; taskId?:string; concurrency?:number; tasks?:string[]; at?:string};
export const suffix = '.tasks.sqlite';
export class JobError extends Error {}
function check(ok:unknown, reason:string):asserts ok { if (!ok) throw new JobError(reason); }
function input(tasks:unknown):Task[] {
  check(Array.isArray(tasks) && tasks.length && tasks.length<=200,'1–200 tasks required');
  return tasks.map(text=>{
    check(typeof text==='string' && text.trim() && text.length<=4000,'Invalid task text');
    return {id:randomUUID(),text:text.trim(),status:'queued',attempt:0};
  });
}
export function swarmCapacity(){
  const configured=Number(process.env.PI_WEB_ULTRA_MAX_CONCURRENT);
  return Number.isInteger(configured)&&configured>0 ? Math.min(8,configured) : 8;
}
function limit(n:unknown,swarm?:{maxConcurrency?:number;context:string}) {
  const max=swarm?Math.min(swarmCapacity(),swarm.maxConcurrency??8):3;
  check(typeof n==='number' && Number.isInteger(n) && n>=1 && n<=max,`Concurrency must be 1–${max}`);
  return n;
}
// Older persisted assignments only carry the warehouse on the source.
function warehouse(source:Source,a:Assignment) {
  return 'warehouse' in a ? a.warehouse : source.warehouse;
}
function calibration(j:Job,a:Assignment) {
  const source=j.source!;
  return j.tasks.find(({assignment:b})=>b?.role==='pcba-class-calibration' &&
    warehouse(source,b)===warehouse(source,a) && b.image===a.image && b.hash===a.hash);
}
function ready(j:Job,t:Task) {
  if(t.status!=='queued') return false;
  if(!j.source) return true;
  const a=t.assignment;
  return !!a && (a.role!=='pcba-obb-annotation'||calibration(j,a)?.status==='completed');
}
function settle(j:Job) {
  if(j.status==='cancelled' || j.tasks.some(t=>t.status==='running'||ready(j,t))) return;
  j.status=j.tasks.every(t=>t.status==='completed')?'completed':'review';
}
// A short synchronous transaction only. Never hold a database lock during model calls.
export function transact<T>(file:string,sid:string,fn:(jobs:Job[],db:DatabaseSync)=>T):T {
  const path=file+suffix;
  if(!existsSync(path)) closeSync(openSync(path,'ax',0o600));
  check(lstatSync(path).isFile(),'Invalid task store');
  const db=new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=1500; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS swarm(enabled INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY,sid TEXT,body TEXT);
      CREATE TABLE IF NOT EXISTS requests(key TEXT PRIMARY KEY,digest TEXT);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,at INTEGER,job TEXT,task TEXT,action TEXT,child TEXT);`);
    const row=db.prepare('SELECT * FROM state WHERE id=1').get();
    check(!row || row.sid===sid,'Session mismatch');
    const before=String(row?.body??'[]');
    const jobs:Job[]=JSON.parse(before);
    const result=fn(jobs,db);
    const after=JSON.stringify(jobs);
    if(after!==before) db.prepare('REPLACE INTO state VALUES (1,?,?)').run(sid,after);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}
export function event(db:DatabaseSync,j:Job,action:string,t?:Task) {
  db.prepare('INSERT INTO events(at,job,task,action,child) VALUES(?,?,?,?,?)').run(Date.now(),j.id,t?.id??null,action,t?.sessionId??null);
}
export function swarmEnabled(db:DatabaseSync){return !!db.prepare('SELECT enabled FROM swarm WHERE enabled=1').get();}
export function toggleSwarm(file:string,sid:string,on:boolean){
  return transact(file,sid,(jobs,db)=>{
    if(on)db.exec('INSERT OR IGNORE INTO swarm VALUES(1)');
    else {
      db.exec('DELETE FROM swarm');
      for(const j of jobs)if(j.shared&&j.status==='running'){j.status='paused';event(db,j,'pause');}
    }
  });
}
export function command(file:string,sid:string,c:Command,now=Date.now(),flow?:{source:Source;assignments:Assignment[]},swarm?:{context:string;trial?:boolean;maxConcurrency?:number}) {
  return transact(file,sid,(jobs,db)=>{
    if(swarm)check(swarmEnabled(db),'请先开启 Swarm');
    if(c.action==='create'||c.action==='append'||c.action==='retry') {
      check(typeof c.key==='string' && c.key.length>0 && c.key.length<=160,'Request key required');
      const fields:unknown[]=[c.action,c.jobId,c.title,c.tasks,c.at,c.concurrency,flow];
      if(swarm)fields.push(swarm.context,!!swarm.trial);
      if(c.action==='retry' &&c.taskId!==undefined){
        check(typeof c.taskId==='string' && c.taskId.trim(),'Invalid task id');
        fields.push(c.taskId);
      }
      const digest=createHash('sha256').update(JSON.stringify(fields)).digest('hex');
      const old=db.prepare('SELECT digest FROM requests WHERE key=?').get(c.key);
      if(old){ check(old.digest===digest,'Request key reused'); return jobs; }
      db.prepare('INSERT INTO requests VALUES (?,?)').run(c.key,digest);
    }
    if(c.action==='create') {
      check(typeof c.title==='string' && c.title.trim() && c.title.length<=120,'Invalid title');
      check(!c.at || (typeof c.at==='string' && Date.parse(c.at)>now),'Invalid schedule');
      const j:Job={id:randomUUID(),created:now,title:c.title.trim(),at:c.at||undefined,concurrency:limit(c.concurrency,swarm),status:c.at?'scheduled':'running',tasks:input(c.tasks)};
      if(swarm){
        check(!flow&&!c.at&&typeof swarm.context==='string'&&swarm.context.trim()&&swarm.context.length<=16000,'共享上下文应为 1–16000 字符');
        check(j.tasks.length<=100&&new Set(j.tasks.map(t=>t.text)).size===j.tasks.length,'每批 1–100 个不同目标');
        j.shared=swarm.context.trim();j.trial=!!swarm.trial;
      }
      if(flow){
        check(flow.source && flow.assignments.length===j.tasks.length,'Invalid flow assignments');
        j.source=flow.source;
        j.tasks.forEach((t,i)=>{
          const a=flow.assignments[i];
          check(a && flow.source.roles.includes(a.role),'Invalid flow assignment');
          t.assignment=a;
        });
        for(const {assignment:a} of j.tasks) if(a?.role==='pcba-obb-annotation')
          check(calibration(j,a),'Missing pcba-class-calibration for this warehouse and image');
      }
      jobs.unshift(j); event(db,j,'create');
    } else {
      const j=jobs.find(job=>job.id===c.jobId);
      check(j && j.status!=='cancelled','Job unavailable');
      check(!!j.shared===!!swarm,'调度类型不匹配');
      if(j.shared)check(['pause','resume','limit'].includes(c.action),'请直接打开原会话继续处理');
      switch(c.action){
        case 'pause': check(['running','scheduled'].includes(j.status),'Not running'); j.status='paused';break;
        case 'resume': check(j.status==='paused','Not paused');if(j.trial&&j.tasks[0].status!=='queued'){check(j.tasks[0].status!=='running','试跑尚未结束');delete j.trial;}j.status=j.at&&Date.parse(j.at)>now?'scheduled':'running';break;
        case 'cancel':
          check(j.status!=='completed','Already completed');j.status='cancelled';
          for(const t of j.tasks) if(t.status==='queued'||t.status==='running') {
            delete t.phase;delete t.lease;t.status='cancelled';t.finished=now;
          }break;
        case 'retry': {
          const retry=j.tasks.filter(t=>(c.taskId===undefined||t.id===c.taskId) &&
            ['failed','interrupted'].includes(t.status) && (!j.source||t.attempt<3));
          check(retry.length && retry.every(t=>t.attempt<3),'No eligible retries');
          for(const t of retry){
            event(db,j,'retry',t);t.status='queued';
            delete t.phase;delete t.lease;delete t.error;delete t.result;
            delete t.sessionId;delete t.started;delete t.finished;
          }
          if(j.status==='review') j.status='running';break;
        }
        case 'limit': j.concurrency=limit(c.concurrency,swarm);break;
        case 'append': check(!j.source,'请新建飞轮调度'); j.tasks.push(...input(c.tasks)); if(['completed','review'].includes(j.status)) j.status='running';break;
        default: throw new JobError('Unknown action');
      }
      event(db,j,c.action);
    }
    check(jobs.length<=100 && jobs.reduce((n,j)=>n+j.tasks.length,0)<=500,'Session task capacity reached');
    return jobs;
  });
}
export const leaseMs=60_000;
function interrupt(db:DatabaseSync,j:Job,t:Task,now:number,reason:string){
  delete t.phase;delete t.lease;t.finished=now;
  if(j.status==='cancelled') t.status='cancelled';
  else {
    t.status='interrupted';t.error=reason+'; verify before retry';
    if(!j.source && j.status==='running') j.status='paused';
  }
  event(db,j,t.status,t);
}
function expire(db:DatabaseSync,j:Job,now:number){
  let changed=false;
  for(const t of j.tasks) if(t.status==='running' && !(t.lease?.id && t.lease.expiresAt>now)){
    interrupt(db,j,t,now,'Worker lease expired');changed=true;
  }
  if(changed){
    settle(j);
    if(j.trial&&j.status==='running')j.status='paused';
  }
}
export function claim(file:string,sid:string,at?:number,maxConcurrency=swarmCapacity()) {
  return transact(file,sid,(jobs,db)=>{
    const now=at??Date.now();
    for(const j of jobs) expire(db,j,now);
    const live=(j:Job)=>j.tasks.filter(t=>t.status==='running').length;
    const active=jobs.reduce((n,j)=>n+live(j),0);
    const swarmMax=Math.min(maxConcurrency,swarmCapacity());
    for(const j of [...jobs].reverse()) {
      if(active>=(j.shared?swarmMax:3))continue;
      if(j.status==='scheduled' && Date.parse(j.at!)<=now) j.status='running';
      if(j.shared&&!swarmEnabled(db))continue;
      if(j.trial&&j.tasks[0].status!=='queued')continue;
      if(j.status!=='running'||live(j)>=j.concurrency) continue;
      const t=j.tasks.find(t=>{
        if(!ready(j,t))return false;
        const a=t.assignment;
        if(!a||!j.source)return true;
        const wh=warehouse(j.source,a);
        return !jobs.some(other=>other.source&&other.tasks.some(active=>{
          const b=active.assignment;
          return active.status==='running'&&b&&b.role===a.role&&b.image===a.image&&warehouse(other.source!,b)===wh;
        }));
      });
      if(!t) { if(j.source) settle(j); continue; }
      t.lease={id:randomUUID(),heartbeatAt:now,expiresAt:now+leaseMs};
      t.status='running'; t.phase='starting'; t.started=now; delete t.error; t.attempt++; event(db,j,'claim',t);
      return {jobId:j.id,title:j.title,task:t,source:j.source,shared:j.shared};
    }
  });
}
export type Lease=NonNullable<ReturnType<typeof claim>>;
// Quota deferral can reuse an attempt number. Only the original claim can write.
function withLease(file:string,sid:string,lease:Lease,at:number|undefined,
  update:(j:Job,t:Task,db:DatabaseSync,now:number)=>void){
  return transact(file,sid,(jobs,db)=>{
    const now=at??Date.now();
    const j=jobs.find(job=>job.id===lease.jobId);
    if(!j||j.status==='cancelled') return false;
    expire(db,j,now);
    const t=j.tasks.find(task=>task.id===lease.task.id);
    if(t?.status!=='running'||t.attempt!==lease.task.attempt||!t.lease?.id||t.lease.id!==lease.task.lease?.id) return false;
    update(j,t,db,now);
    return true;
  });
}
export function heartbeat(file:string,sid:string,lease:Lease,at?:number){
  return withLease(file,sid,lease,at,(_j,t,_db,now)=>{
    t.lease!.heartbeatAt=now;t.lease!.expiresAt=now+leaseMs;
  });
}
// A lease may have waited for another parent's endpoint slot. Reserve launch
// atomically so a lower limit drains running children without starting extras.
export function startSwarmClaim(file:string,sid:string,lease:Lease){
  let start=false;
  withLease(file,sid,lease,undefined,(j,t,db)=>{
    if(!j.shared||t.phase!=='starting')return;
    const running=j.tasks.filter(x=>x.status==='running'&&x.phase==='running').length;
    if(j.status==='running'&&swarmEnabled(db)&&running<j.concurrency){
      t.phase='running';start=true;return;
    }
    delete t.phase;delete t.lease;delete t.started;
    t.status='queued';t.attempt--;event(db,j,'requeue',t);
  });
  return start;
}
export function deferClaim(file:string,sid:string,lease:Lease,reason:string,at?:number){
  return withLease(file,sid,lease,at,(j,t,db)=>{
    delete t.phase;delete t.sessionId;delete t.lease;
    j.status='paused';t.status='queued';t.attempt--;t.error=reason;delete t.started;
    event(db,j,'quota',t);
  });
}
export function report(file:string,sid:string,lease:Lease,patch:Pick<Task,'sessionId'|'error'|'result'|'status'|'phase'>,at?:number) {
  return withLease(file,sid,lease,at,(j,t,db,now)=>{
    if(patch.status==='running') {
      // start() may return a queued snapshot after a running notification.
      if(patch.sessionId) t.sessionId=patch.sessionId;
      if(patch.phase && (patch.phase==='running'||!t.phase||t.phase==='starting')) t.phase=patch.phase;
    } else {
      Object.assign(t,patch);
      delete t.phase;delete t.lease;
      t.finished=now;
    }
    event(db,j,patch.status,t);settle(j);
    if(j.trial&&t.status!=='running'&&j.status==='running')j.status='paused';
  });
}
// Called once on cold start, before any new claims. Never replay an uncertain worker.
export function recover(file:string,sid:string) {
  return transact(file,sid,(jobs,db)=>{
    for(const j of jobs){
      for(const t of j.tasks) if(t.status==='running') {
        interrupt(db,j,t,Date.now(),'Worker interrupted');
      }
      settle(j);
      if(j.shared&&j.status==='running')j.status='paused';
    }
    return jobs;
  });
}
