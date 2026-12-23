import {build} from 'esbuild';
import {chromium} from 'playwright';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../',import.meta.url)),dir=mkdtempSync(tmpdir()+'/swarm-control-')+'/';
const browser=await chromium.launch({env:{...process.env,LD_LIBRARY_PATH:'/home/aoi/miniconda3/envs/agentSMark/lib'}});
try{for(const v41 of [true,false]){
const {outputFiles}=await build({absWorkingDir:root,alias:{'@':root},bundle:true,write:false,outdir:'out',jsx:'automatic',minify:true,
  define:{'process.env.NEXT_PUBLIC_SWARM_V41':v41?'undefined':'"0"'},stdin:{resolveDir:root,loader:'tsx',contents:`
import {createRoot} from 'react-dom/client';
import {useState} from 'react';
import {SwarmControl,SwarmSurface,useSwarmAnchor} from './components/SwarmControl';
const job={id:'1',title:'56 类元件判别 · 按仓复核',status:'running',concurrency:4,tasks:['散图 G · 仓 A','整板 · B001_TOP.json','散图 G · 仓 C','整板 · B004_TOP.json','料号冲突检查','汇总抽检记录'].map((text,i)=>({text,id:String(i),sessionId:i<4?'child-'+i:null,status:['completed','completed','running','interrupted','queued','queued'][i],result:i<2?'已整理待审清单，未写入标注。':'',live:i===2}))};
const state={enabled:true,maxConcurrency:8,jobs:[job]};
window.calls=[];
window.fetch=async(url,init)=>{
 const b=JSON.parse(init.body||'{}');
 window.calls.push([url,b.action]);
 if(url==='/api/swarm/overview')return Response.json({active:2,unread:1,partial:true,groups:[{key:'1',sessionId:'demo',title:'全局分工',status:'running',completed:2,total:6,running:1,queued:2,issues:1}]});
 if(url==='/api/sessions/slow/swarm')await new Promise(resolve=>window.finish=resolve);
 if(url==='/api/sessions/off/swarm')return Response.json({enabled:false,jobs:[]});
 if(b.action==='enable'||b.action==='disable')state.enabled=b.action==='enable';
 if(b.action==='pause'||b.action==='resume')job.status=b.action==='pause'?'paused':'running';
 if(b.action==='limit')job.concurrency=b.concurrency;
 return Response.json(state);
};
const noop=()=>{};
function Chat({id,admin}){
 return <><div style={{position:'relative',flex:1,padding:12}}><p>按我们讨论的标准，每仓一个会话。</p><h3>跨仓复核 · 模拟</h3><div ref={useSwarmAnchor()} data-swarm-host={id}/></div>
 <textarea id="chat"/><nav>Plan　 Extra　 Ultra
 <SwarmControl key={admin+id} sessionId={id} onReady={noop} onDispatch={noop} onOpen={window.choose} onInsert={t=>document.querySelector('#chat').value+=t}/></nav></>;
}
function Fixture(){
 const [id,choose]=useState('demo'),[admin,login]=useState('alice');
 window.choose=choose;window.login=login;
 return <SwarmSurface admin={admin} sessionId={id} onOpen={choose}>{id&&<Chat key={id} id={id} admin={admin}/>}</SwarmSurface>;
}
createRoot(document.querySelector('article')).render(<Fixture/>);`}});
const asset=ext=>outputFiles.find(f=>f.path.endsWith(ext)).text;
const preview=dir+(v41?'preview':'legacy')+'.html';
writeFileSync(preview,`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>模拟会话</title><style>body{--bg:#fff;--text:#202824;--text-muted:#67736f;--bg-hover:#f3f6f5;--accent:#147462;--border:#ddd;margin:0;color:var(--text);font:14px/1.7 system-ui;display:grid;grid-template-columns:220px 1fr 52px;height:100dvh}aside{padding:16px;background:#edf4f2}article{position:relative;min-width:0;display:flex;flex-direction:column}article p{background:#f2f5f4;width:fit-content;padding:12px;border-radius:8px;margin-left:auto}#chat{height:64px;margin:0 12px;border:1px solid #cbd5d0;border-radius:8px;padding:12px;font:inherit}nav{display:flex;align-items:center;padding:8px 16px;font-size:12px;gap:10px}[data-swarm-host]{position:absolute;inset:0;pointer-events:none;overflow:hidden} @media(max-width:600px){aside{display:none}body{grid-template-columns:1fr}}${asset('.css')}</style><aside>项目<br><br>56 类元件判别与校正</aside><article></article><aside></aside><script>${asset('.js').replaceAll('</script','<\\/script')}</script>`);
for(const width of [1060,360]){
 const p=await browser.newPage({viewport:{width,height:780}});p.setDefaultTimeout(4000);
 const errors=[];p.on('pageerror',e=>errors.push(e.message));p.on('dialog',d=>{errors.push(d.message());d.dismiss()});
 await p.goto('file://'+preview);
 const click=name=>p.getByRole('button',{name,exact:true}).click();
 const tab=name=>p.getByRole('tab',{name,exact:true}).click();
 const shot=name=>p.screenshot({path:dir+(v41?'':'legacy-')+name+width+'.png'});
 const enabled=()=>p.locator('[aria-label="Swarm"][aria-pressed=true]').waitFor();
 const orb=p.getByTitle('子会话进度');await enabled();await orb.waitFor();assert.match(await orb.innerText(),/^2\/6/);await shot('orb');
 const b=await orb.boundingBox(),host=await p.locator('[data-swarm-host]').boundingBox();assert.ok(b.x>host.x+host.width-60);
 await p.mouse.move(b.x+20,b.y+20);await p.mouse.down();await p.mouse.move(1,1,{steps:8});await p.mouse.up();await p.waitForTimeout(100);
 assert.ok((await orb.boundingBox()).x>=host.x);await p.reload();await enabled();await orb.waitFor();assert.ok(Math.abs((await orb.boundingBox()).x-host.x-10)<2);
 await orb.click();await shot('panel');assert.equal(await p.locator('section textarea').count(),0);
 await p.getByLabel('并发上限').selectOption('8');await p.waitForFunction(()=>document.querySelector('[aria-label="并发上限"]').value==='8');
 await click('暂停派发');await click('继续');await click('异常');assert.equal(await p.locator('details').count(),1);
 await click('带回主会话');assert.match(await p.locator('#chat').inputValue(),/@session:child-3/);
 await click('Swarm');await p.locator('[aria-label="Swarm"][aria-pressed=false]').waitFor();
 if(v41){
   await orb.click();await p.getByLabel('全局任务').waitFor();await shot('all');
   await p.keyboard.press('Escape');await orb.waitFor();await orb.click();
   await tab('异常');await p.getByLabel('异常记录').waitFor();await p.getByTitle('刷新').click();
   await tab('当前会话');await p.getByText('当前会话未开启 Swarm').waitFor();
   assert.ok(await p.getByTitle('刷新').isDisabled());
   await p.evaluate(()=>{window.panel=document.querySelector('[aria-label="Swarm 子会话"]');window.choose('slow')});
   await p.waitForFunction(()=>!!window.finish);
   await p.evaluate(()=>window.choose('off'));await p.waitForFunction(()=>window.calls.some(([url])=>url.includes('/off/')));
   await p.evaluate(()=>window.finish());await p.getByText('当前会话未开启 Swarm').waitFor();
   await tab('全部任务');await p.evaluate(()=>window.choose(undefined));await p.locator('nav').waitFor({state:'hidden'});
   await p.getByRole('button',{name:/注册.*S1/}).waitFor();
   assert.ok(await p.evaluate(()=>window.panel===document.querySelector('[aria-label="Swarm 子会话"]')));
   await p.getByTitle('进入主会话').click();await p.locator('nav').waitFor();
   assert.equal(await p.getByRole('tab',{name:'全部任务'}).getAttribute('aria-selected'),'true');
   await p.evaluate(()=>window.login('bob'));await orb.waitFor();assert.equal(await orb.count(),1);
   assert.deepEqual(await p.evaluate(()=>window.calls.filter(([url,action])=>url!=='/api/swarm/overview'&&!action).map(([url])=>url)),
    ['demo','slow','off','demo','demo'].map(id=>'/api/sessions/'+id+'/swarm'));
 }else{
   await orb.waitFor({state:'hidden'});
   assert.equal(await p.locator('[data-swarm-global]').count(),0);
   assert.equal(await p.evaluate(()=>window.calls.some(([url])=>url==='/api/swarm/overview')),false);
 }
 await click('Swarm');await enabled();await orb.waitFor();assert.deepEqual(errors,[]);
 console.log(v41?'V4.1':'legacy',width,'passed',dir);await p.close();
}
}}finally{await browser.close()}
