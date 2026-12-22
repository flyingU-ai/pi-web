import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {claim,command,deferClaim,heartbeat,leaseMs,recover,report,transact} from './workspace-jobs.ts';

function setup(t,tasks=['one']){
  const dir=mkdtempSync(join(tmpdir(),'workspace-lease-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=[join(dir,'session.jsonl'),'root'];
  const {id:jobId}=command(...db,{action:'create',key:'create',title:'test',concurrency:3,tasks},0)[0];
  return {db,view:()=>transact(...db,j=>j[0]),cmd:c=>command(...db,{jobId,...c})};
}

test('heartbeat persists and late completion interrupts even without a sweep',t=>{
  const {db,view}=setup(t);
  const l=claim(...db,0);
  assert.ok(l.task.lease.id);
  report(...db,l,{status:'running',phase:'running',sessionId:'child'},1);
  assert.ok(heartbeat(...db,l,10));
  assert.deepEqual(view().tasks[0].lease,{id:l.task.lease.id,heartbeatAt:10,expiresAt:10+leaseMs});
  claim(...db,leaseMs);
  assert.equal(view().tasks[0].status,'running');
  assert.equal(report(...db,l,{status:'completed',result:'late'},10+leaseMs),false);
  assert.equal(heartbeat(...db,l,11+leaseMs),false);
  const {status,tasks:[task]}=view();
  assert.equal(status,'review');
  assert.equal(task.status,'interrupted');
  assert.equal(task.sessionId,'child');
  assert.equal(task.finished,10+leaseMs);
  for(const key of ['lease','phase','result']) assert.equal(task[key],undefined);
  assert.equal(claim(...db,2*leaseMs),undefined);
});

test('claim sweeps full capacity, pauses remaining work and never replays',t=>{
  const {db,view}=setup(t,['a','b','c','d']);
  for(let i=0;i<3;i++) claim(...db,0);
  assert.equal(claim(...db,leaseMs),undefined);
  assert.equal(view().status,'paused');
  assert.deepEqual(view().tasks.map(t=>t.status),['interrupted','interrupted','interrupted','queued']);
});

test('quota attempt reuse fences old worker; active cancellation survives restart',t=>{
  const {db,cmd,view}=setup(t);
  const old=claim(...db,0);
  deferClaim(...db,old,'quota',1);
  cmd({action:'resume'});
  const next=claim(...db,2);
  assert.equal(next.task.attempt,old.task.attempt);
  assert.notEqual(next.task.lease.id,old.task.lease.id);
  assert.equal(heartbeat(...db,old,3),false);
  assert.equal(deferClaim(...db,old,'quota',3),false);
  assert.equal(report(...db,old,{status:'completed'},3),false);
  assert.deepEqual(view().tasks[0],next.task);
  cmd({action:'cancel'});
  assert.equal(report(...db,next,{status:'completed'},4),false);
  recover(...db);
  assert.equal(view().tasks[0].status,'cancelled');
  assert.equal(view().tasks[0].lease,undefined);
});

test('legacy running state and live leases both require review on restart',t=>{
  const {db,view}=setup(t,['a','b']);
  claim(...db);claim(...db);
  transact(...db,j=>{delete j[0].tasks[0].lease;});
  recover(...db);
  assert.equal(view().status,'review');
  assert.ok(view().tasks.every(t=>t.status==='interrupted'&&!t.lease&&!t.phase));
  assert.equal(claim(...db),undefined);
});

test('retry targets one eligible task and binds its id to the request key',t=>{
  const {db,view,cmd}=setup(t,['a','b','c']);
  for(const status of ['failed','completed','interrupted']) report(...db,claim(...db),{status});
  const [a,b,c]=view().tasks;
  const retry={action:'retry',taskId:c.id,key:'one'};
  for(const taskId of [b.id,'missing','',null]) assert.throws(()=>cmd({...retry,taskId}));
  cmd(retry);
  cmd(retry);
  assert.throws(()=>cmd({...retry,taskId:a.id}),/Request key reused/);
  assert.throws(()=>cmd({action:'retry',key:'one'}),/Request key reused/);
  assert.deepEqual(view().tasks.slice(0,2),[a,b]);
  const next=claim(...db);
  assert.equal(next.task.id,c.id);
  assert.equal(next.task.attempt,2);
  assert.equal(claim(...db),undefined);
  cmd({action:'retry',key:'batch'});
  assert.equal(claim(...db).task.id,a.id);
});
