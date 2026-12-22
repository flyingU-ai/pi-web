import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {mkdtempSync,existsSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {suffix} from './workspace-jobs.ts';

test('first Swarm dispatch promotes only the scoped live parent',async t=>{
  const root=mkdtempSync(join(tmpdir(),'swarm-first-'));
  const dir=join(root,'alice');
  const manager=SessionManager.create(root,join(dir,'project'));
  manager.appendCustomEntry('initial',{test:true});
  const id=manager.getSessionId(),file=manager.getSessionFile();
  const rpc={sessionFile:file,isAlive:()=>true,inner:{sessionManager:manager}};
  const f=globalThis.swarmFirst={dir,file,rpc,admin:'alice',wakes:[],invalidated:0};
  const mocks={
    'session-reader':`export const resolveSessionPath=()=>f.file,getSessionEntries=()=>[],cacheSessionPath=()=>{},invalidateSessionListCache=()=>f.invalidated++`,
    'web-admin-scope':`export const withWebAdmin=(_,fn)=>fn(),currentWebAdmin=()=>f.admin,resolveWebSessionDirAsync=()=>f.dir,fileIsUnder=(p,d)=>p.startsWith(d+'/')`,
    'rpc-manager':`export const getRpcSession=()=>f.rpc,getRunningRpcSessionIds=()=>[]`,
    'subagents':`export const readSubagentRun=entries=>f.child&&entries.length`,
    'subagent-settings':`export const isBuiltInSubagentsEnabled=()=>true`,
    'workspace-runner':`export const initialize=()=>{},swarmMaxConcurrency=()=>1,wake=(file,id)=>f.wakes.push([file,id,f.rpc.inner.sessionManager.flushed])`,
    'session-title':`export class TitleTimeoutError extends Error{}; export const draftSwarm=async (_,text)=>({context:text,targets:['one']})`,
  };
  const hooks=registerHooks({resolve(name,ctx,next){
    if(name==='@/lib/workspace-jobs')return next(new URL('./workspace-jobs.ts',import.meta.url).href,ctx);
    const code=mocks[name.slice(6)];
    if(name.startsWith('@/lib/')&&code)return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.swarmFirst;'+code)};
    return next(name,ctx);
  }});
  t.after(()=>{hooks.deregister();delete globalThis.swarmFirst;rmSync(root,{recursive:true,force:true});});
  const api=await import('../app/api/sessions/[id]/swarm/route.ts');
  const draft=await import('../app/api/sessions/[id]/swarm/draft/route.ts');
  const request=(body,route=api)=>{
    const method=body?'POST':'GET';
    return route[method]({method,json:async()=>body},{params:Promise.resolve({id})});
  };
  const enable={action:'enable'};
  f.admin='';assert.equal((await request(enable)).status,404);f.admin='alice';
  f.dir=join(root,'bob');assert.equal((await request(enable)).status,404);f.dir=dir;
  for(const other of [undefined,{...rpc,isAlive:()=>false},{...rpc,sessionFile:file+'x'}]){
    f.rpc=other;assert.equal((await request(enable)).status,404);
  }
  f.rpc=rpc;f.child=true;assert.equal((await request(enable)).status,400);f.child=false;
  assert.equal((await (await request()).json()).enabled,false);
  assert.equal(existsSync(file+suffix),false);
  assert.equal((await (await request(enable)).json()).enabled,true);
  const proposal=await (await request({text:'first'},draft)).json();
  assert.deepEqual(proposal,{context:'first',targets:['one']});
  const create={action:'create',key:'test',title:'first',tasks:proposal.targets,context:proposal.context,concurrency:1,confirmed:true};
  assert.equal((await request({...create,confirmed:false})).status,400);
  assert.equal((await request({...create,tasks:[]})).status,400);
  assert.equal(existsSync(file),false);
  assert.equal((await request(create)).status,200);
  assert.deepEqual(f.wakes,[[file,id,true]]);
  assert.equal(f.invalidated,1);
  assert.equal((await (await request(create)).json()).jobs.length,1);
  manager.appendMessage({role:'user',content:'next',timestamp:Date.now()});
  const rows=readFileSync(file,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r=>r.type),['session','custom','message']);
  assert.equal(rows[0].id,id);
  f.rpc=undefined;
  assert.equal((await (await request()).json()).enabled,true);
  f.dir=join(root,'bob');assert.equal((await request()).status,404);
});
