import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {claim,command,report,deferClaim,recover,transact} from './workspace-jobs.ts';
function setup(t){
 const d=mkdtempSync(join(tmpdir(),'pi-tasks-'));t.after(()=>rmSync(d,{recursive:true,force:true}));
 const file=join(d,'date_root.jsonl');writeFileSync(file,'');
 const create={action:'create',key:'batch',title:'sample',concurrency:3,tasks:Array.from({length:20},(_,i)=>`inspect ${i}`)};
 return {file,create,cmd:c=>command(file,'root',c),take:()=>claim(file,'root'),view:()=>transact(file,'root',j=>j[0])};
}
test('mixed stores leave retired delegations inert and preserve normal task capacity', t => {
  const {file, create, cmd, take} = setup(t);
  cmd(create);
  const ordinary = transact(file, 'root', jobs => jobs[0]);
  const db = new DatabaseSync(file + '.tasks.sqlite');
  t.after(() => db.close());
  const old = {
    ...ordinary, id: 'legacy', shared: 'old context', trial: false,
    tasks: [
      {...ordinary.tasks[0], id: 'waiting'},
      {...ordinary.tasks[1], id: 'active', status: 'running', lease: {id: 'old', expiresAt: 1}},
    ],
  };
  db.prepare('UPDATE state SET body=? WHERE id=1').run(JSON.stringify([ordinary, old]));
  assert.deepEqual(recover(file, 'root'), [ordinary]);
  assert.throws(() => cmd({action: 'pause', jobId: old.id}), /unavailable/);
  assert.deepEqual(cmd({...create, key: 'next'}).map(j => j.title), ['sample', 'sample']);
  const leases = [take(), take(), take()];
  assert.deepEqual(leases.map(l => l.jobId), Array(3).fill(ordinary.id));
  assert.equal(take(), undefined);
  for (const lease of leases) report(file, 'root', lease, {status: 'completed'});
  assert.deepEqual(JSON.parse(db.prepare('SELECT body FROM state').get().body)[1], old);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events WHERE job=?').get(old.id).n, 0);
});
test('20 tasks: duplicate requests, pause, lower limit, resume, unique completion',t=>{
 const {file,create,cmd,take,view}=setup(t);const jobId=cmd(create)[0].id;
 assert.equal(cmd(create).length,1);assert.throws(()=>cmd({...create,title:'different'}));
 const started=[take(),take(),take()];assert.ok(!take());cmd({action:'pause',jobId});
 for(const l of started)report(file,'root',l,{status:'completed'});
 assert.ok(!take());cmd({action:'limit',jobId,concurrency:1});cmd({action:'resume',jobId});
 for(let n=0;n<17;n++){const l=take();assert.ok(l&&!take());report(file,'root',l,{status:'completed'});}
 assert.equal(view().status,'completed');assert.ok(!take());
 const append={action:'append',jobId,key:'more',tasks:['one more']};cmd(append);cmd(append);assert.equal(view().tasks.length,21);
 cmd({action:'cancel',jobId});assert.ok(!take());assert.throws(()=>claim(file,'other'));
});
test('restart quarantines in-flight work and rejects stale completion even after retry',t=>{
 const {file,create,cmd,take,view}=setup(t);const jobId=cmd(create)[0].id;const old=take();
 recover(file,'root');assert.equal(view().status,'paused');assert.equal(view().tasks[0].status,'interrupted');assert.ok(!take());
 cmd({action:'retry',jobId,key:'again'});cmd({action:'resume',jobId});const next=take();assert.equal(next.task.attempt,2);
 assert.equal(report(file,'root',old,{status:'running',phase:'running',sessionId:'old'}),false);
 assert.equal(view().tasks[0].phase,'starting');assert.equal(view().tasks[0].sessionId,undefined);
 assert.equal(report(file,'root',old,{status:'completed'}),false);assert.equal(view().tasks[0].status,'running');
});
test('cancel, failure and recovery clear phases and reject late updates',t=>{
 const {file,create,cmd,take,view}=setup(t);const jobId=cmd(create)[0].id;
 const a=take(),b=take();assert.equal(a.task.phase,'starting');
 report(file,'root',a,{status:'failed'});
 recover(file,'root');assert.ok(view().tasks.every(task=>!task.phase));
 cmd({action:'resume',jobId});const c=take();
 cmd({action:'cancel',jobId});
 for(const lease of [a,b,c])assert.equal(report(file,'root',lease,{status:'running',phase:'queued'}),false);
 assert.ok(view().tasks.every(task=>!task.phase));
});
test('quota refusal pauses dispatch without consuming retries',t=>{
 const {file,create,cmd,take,view}=setup(t);const jobId=cmd(create)[0].id;
 deferClaim(file,'root',take(),'quota');assert.equal(view().status,'paused');assert.ok(!take());
 assert.equal(view().tasks[0].phase,undefined);assert.equal(view().tasks[0].attempt,0);cmd({action:'resume',jobId});assert.equal(take().task.attempt,1);
});
test('scheduled work is not claimed early; invalid requests roll back',t=>{
 const {file,create,cmd,take}=setup(t);assert.throws(()=>cmd({...create,concurrency:30}));
 const at=Date.now()+60000;cmd({...create,at:new Date(at).toISOString()});assert.ok(!take());assert.ok(claim(file,'root',at));
});
test('route to real SQLite and simulated child controller, owner boundary and completion',async t=>{
 const {file,create}=setup(t);globalThis.jobsTestFile=file;globalThis.executions=0;
 const gate=Promise.withResolvers();const updates=[];
 globalThis.jobsStart=async(...args)=>{
   const sessionId=String(++globalThis.executions);
   const run={sessionId,status:'queued'};
   const update=status=>args[6]({...run,status});updates.push(update);
   update('queued');if(sessionId==='2')update('running');
   return {run,completion:gate.promise};
 };
 t.after(()=>{delete globalThis.jobsStart;});
 const stubs=new Map([
 ['@/lib/session-reader','export const resolveSessionPath=id=>id==="root"?globalThis.jobsTestFile:null'],
 ['@/lib/subagent-settings','export const isBuiltInSubagentsEnabled=()=>true'],
 ['@/lib/web-admin-scope','export const withWebAdmin=(_,fn)=>fn(),fileIsUnder=()=>!globalThis.jobsOutside,resolveWebSessionDirAsync=()=>"base"'],
 ['./web-admin-scope','export const currentWebAdmin=()=>"test",adminFromSessionFile=()=>"test",runWithWebAdmin=(_,fn)=>fn(),sessionsStoreRoot=()=>""'],
 ['./rpc-manager',`export const abortSubagent=async()=>{},startWorkspaceWorker=globalThis.jobsStart`],
 ]);
 const hooks=registerHooks({resolve(name,ctx,next){if(stubs.has(name))return{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(stubs.get(name))};if(name.endsWith('workspace-jobs')||name.endsWith('workspace-runner'))return next(new URL(name.split('/').at(-1)+'.ts',import.meta.url).href,ctx);return next(name,ctx);}});
 t.after(()=>hooks.deregister());const api=await import('../app/api/sessions/[id]/tasks/route.ts');const ctx={params:Promise.resolve({id:'root'})};
 const post=()=>api.POST({json:async()=>create},ctx);globalThis.jobsOutside=true;assert.equal((await post()).status,404);globalThis.jobsOutside=false;
 assert.equal((await post()).status,200);assert.equal((await post()).status,200);
 for(let i=0;i<100 && updates.length<3;i++)await new Promise(r=>setTimeout(r,10));
 const tasks=async()=>(await (await api.GET({},ctx)).json()).jobs[0].tasks;
 const live=await tasks();assert.equal(updates.length,3);
 assert.deepEqual(live.slice(0,4).map(t=>[t.status,t.phase]),[
   ['running','queued'],['running','running'],['running','queued'],['queued',undefined]]);
 assert.equal(live[0].sessionId,'1');
 updates[0]('running');updates[0]('queued');updates[1]('completed');
 assert.deepEqual((await tasks()).slice(0,3).map(t=>t.phase),['running','running','queued']);
 gate.resolve({status:'completed',result:'ok'});
 for(let i=0;i<100 && globalThis.executions<20;i++)await new Promise(r=>setTimeout(r,20));
 const {jobs}=await (await api.GET({},ctx)).json();assert.equal(jobs[0].status,'completed');assert.equal(globalThis.executions,20);assert.equal(jobs[0].tasks[0].result,'ok');
 updates[0]('running');assert.ok((await tasks()).every(t=>!t.phase));
});
