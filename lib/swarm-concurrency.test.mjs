import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {command,claim,startSwarmClaim,report,toggleSwarm,transact} from './workspace-jobs.ts';

function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'swarm-limit-'));
  const previous=process.env.PI_WEB_ULTRA_MAX_CONCURRENT;
  delete process.env.PI_WEB_ULTRA_MAX_CONCURRENT;
  t.after(()=>{
    if(previous!==undefined)process.env.PI_WEB_ULTRA_MAX_CONCURRENT=previous;
    else delete process.env.PI_WEB_ULTRA_MAX_CONCURRENT;
    rmSync(dir,{recursive:true,force:true});
  });
  return dir;
}
const create={action:'create',title:'batch',tasks:Array.from({length:18},(_,i)=>String(i)),key:'a',concurrency:8,confirmed:true,context:'shared'};
test('pilot, live decrease, paused reservations and explicit caps',t=>{
  const args=[join(setup(t),'file'),'sid'];
  toggleSwarm(...args,true);
  const send=c=>command(...args,c,Date.now(),undefined,{context:'shared',trial:true});
  assert.throws(()=>command(...args,create));
  for(const concurrency of [0,9,1.5])assert.throws(()=>send({...create,concurrency}));
  const [{id:jobId}]=send(create);
  const pilot=claim(...args);
  assert.equal(claim(...args),undefined);
  report(...args,pilot,{status:'completed'});
  assert.equal(claim(...args),undefined);
  send({action:'resume',jobId});
  const leases=Array.from({length:8},()=>claim(...args));
  assert.equal(claim(...args),undefined);
  assert.ok(startSwarmClaim(...args,leases[0]));
  send({action:'limit',jobId,concurrency:1});
  assert.equal(startSwarmClaim(...args,leases[1]),false);
  send({action:'pause',jobId});
  send({action:'limit',jobId,concurrency:8});
  for(const lease of leases.slice(2))assert.equal(startSwarmClaim(...args,lease),false);
  assert.equal(transact(...args,j=>j[0].tasks.filter(t=>t.status==='running').length),1);
  process.env.PI_WEB_ULTRA_MAX_CONCURRENT='2';
  assert.throws(()=>send({action:'limit',jobId,concurrency:3}));
  send({action:'resume',jobId});
  assert.ok(claim(...args));assert.equal(claim(...args),undefined);
});

test('API and real endpoint pool share eight slots across parents',async t=>{
  const dir=setup(t);
  const gates=[];
  globalThis.swarmFixture={file:id=>join(dir,id),launch:async id=>{
    const gate=Promise.withResolvers();gates.push({id,...gate});await gate.promise;
    return {id,summary:'done'};
  }};
  const stubs={
    'session-reader':'export const resolveSessionPath=globalThis.swarmFixture.file,getSessionEntries=()=>[]',
    'subagents':'export const readSubagentRun=()=>null',
    'subagent-settings':'export const isBuiltInSubagentsEnabled=()=>true',
    'web-admin-scope':`export const withWebAdmin=(_,fn)=>fn(),runWithWebAdmin=withWebAdmin,currentWebAdmin=()=>"test",adminFromSessionFile=currentWebAdmin,sessionsStoreRoot=()=>"",resolveWebSessionDirAsync=()=>"base",fileIsUnder=()=>true`,
    'rpc-manager':`export const getRunningRpcSessionIds=()=>[],abortSubagent=()=>{},startWorkspaceWorker=()=>{},getRpcSession=id=>({isAlive:()=>true,sessionFile:globalThis.swarmFixture.file(id),inner:{model:{provider:'cloud',baseUrl:id==='local'?'http://localhost:1234':'https://example.org'}}})`,
    'swarm-child':'export const launchChild=globalThis.swarmFixture.launch',
  };
  const hooks=registerHooks({resolve(name,ctx,next){
    const key=name.split('/').at(-1);
    if(stubs[key])return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(stubs[key])};
    if(['workspace-jobs','workspace-runner','subagent-queue','subagent-scheduler','ultra-mode'].includes(key))return next(new URL(key+'.ts',import.meta.url).href,ctx);
    return next(name,ctx);
  }});
  t.after(()=>{hooks.deregister();delete globalThis.swarmFixture;});
  const api=await import('../app/api/sessions/[id]/swarm/route.ts');
  const request=async(id,c)=>{
    const method=c?'POST':'GET';
    const res=await api[method]({method,json:async()=>c},{params:{id}});
    return res.json();
  };
  for(const id of ['local','a','b'])writeFileSync(join(dir,id),'');
  assert.equal((await request('local')).maxConcurrency,1);
  await request('local',{action:'enable'});
  assert.ok((await request('local',create)).error);
  process.env.PI_WEB_ULTRA_MAX_CONCURRENT='3';
  assert.equal((await request('a')).maxConcurrency,3);
  delete process.env.PI_WEB_ULTRA_MAX_CONCURRENT;
  for(const id of ['a','b'])assert.equal((await request(id,{action:'enable'})).maxConcurrency,8);
  const wait=async n=>{for(let i=0;i<100&&gates.length<n;i++)await delay(10);assert.equal(gates.length,n);};
  const a=await request('a',{...create,concurrency:1});
  await wait(1);
  await request('a',{action:'limit',jobId:a.jobs[0].id,concurrency:8});
  await wait(8);
  const b=await request('b',create);
  await delay(50);assert.equal(gates.length,8);
  await request('a',{action:'pause',jobId:a.jobs[0].id});
  gates[0].resolve();await wait(9);assert.equal(gates[8].id,'b');
  await request('b',{action:'pause',jobId:b.jobs[0].id});
  for(const gate of gates)gate.resolve();
  await delay(50);assert.equal(gates.length,9);
});
