import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readdirSync,readFileSync,rmSync,statSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerProofSession} from './model-proof.mjs';

test('concurrent child and parent, retry, isolation and mismatched model',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pi-proof-'));
  process.env.PI_WEB_PROOF_DIR=root;
  t.after(()=>{delete process.env.PI_WEB_PROOF_DIR;rmSync(root,{recursive:true})});
  const model={provider:'openai',api:'openai-responses',id:'astra'};
  const rt={streamSimple(m,input,o){
    const done=(async()=>{
      await o.onPayload({model:m.id});
      o.onResponse({status:429,headers:{}});
      o.onResponse({status:200,headers:{'x-request-id':o.sessionId}});
      for(const type of ['response.created','response.completed'])o.onProviderStreamEvent({type,response:{id:o.sessionId,model:m.id}});
      return {stopReason:'stop',responseId:o.sessionId,provider:m.provider,model:m.id,content:[{type:'text',text:'private-text'}]};
    })();
    return {result:()=>done};
  }};
  const parent={sessionId:'parent',modelRuntime:rt,model};
  const child={...parent,sessionId:'child'};
  registerProofSession(parent,'alice');registerProofSession(child,'bob','parent');
  const run=id=>rt.streamSimple(model,{messages:[]},{sessionId:id}).result();
  await Promise.all([run('parent'),run('child')]);
  child.model={...model,id:'other'};
  await run('child');
  await new Promise(resolve=>setImmediate(resolve));
  const files=readdirSync(root,{recursive:true}).filter(f=>f.endsWith('.json'));
  assert.equal(files.length,3);
  const rows=files.map(f=>{
    const file=join(root,f);assert.equal(statSync(file).mode & 0o777,0o400);
    const text=readFileSync(file,'utf8');assert(!text.includes('private-text'));return JSON.parse(text);
  });
  assert.equal(rows.filter(x=>x.level==='T2').length,2);
  assert.equal(rows.filter(x=>x.parent_session_id==='parent').length,2);
  assert(rows.every(x=>x.request_id===x.session_id && x.attempts.length===2));
  chmodSync(root,0o755);await run('parent');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(readdirSync(root,{recursive:true}).filter(f=>f.endsWith('.json')).length,3);
});
