import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {claim,report,command,toggleSwarm,recover,transact} from './workspace-jobs.ts';
function setup(t){
 const dir=mkdtempSync(join(tmpdir(),'swarm-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const args=[join(dir,'root'),'sid'];
 const tasks=Array.from({length:100},(_,i)=>`repo-${i}`);
 const create=(over={})=>command(...args,{action:'create',tasks,title:'batch',concurrency:3,key:'key',...over},10,undefined,{context:'shared',trial:true});
 return {args,create};
}
test('100 normal sessions: single pilot, explicit release, bounded slots, no lost targets',t=>{
 const {args,create}=setup(t);assert.throws(()=>create());toggleSwarm(...args,true);
 const [{id:jobId}]=create();assert.equal(create().length,1);
 const first=claim(...args);assert.equal(first.shared,'shared');assert.equal(claim(...args),undefined);
 report(...args,first,{status:'completed',sessionId:'first'});assert.equal(claim(...args),undefined);
 const resume=()=>command(...args,{action:'resume',jobId},Date.now(),undefined,{context:''});
 assert.throws(()=>command(...args,{action:'resume',jobId}));toggleSwarm(...args,false);assert.throws(resume);
 toggleSwarm(...args,true);resume();const seen=new Set([first.task.text]);
 for(let i=0;i<33;i++){
   const batch=[claim(...args),claim(...args),claim(...args)];assert.equal(claim(...args),undefined);
   for(const x of batch){seen.add(x.task.text);report(...args,x,{status:'completed',sessionId:x.task.id});}
 }
 assert.equal(seen.size,100);assert.equal(transact(...args,j=>j[0].status),'completed');
});
test('reject duplicate targets, >100 and auto-resume on restart',t=>{
 const {args,create}=setup(t);toggleSwarm(...args,true);assert.throws(()=>create({tasks:['a',' a']}));assert.throws(()=>create({tasks:Array.from({length:101},(_,i)=>String(i))}));
 create();claim(...args);const [j]=recover(...args);assert.equal(j.status,'paused');assert.equal(j.tasks[0].status,'interrupted');assert.equal(claim(...args),undefined);
});
