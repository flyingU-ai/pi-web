import {build} from 'esbuild';
import {chromium} from 'playwright';
import {mkdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../',import.meta.url)),dir=root+'../media/swarm-monitor/';mkdirSync(dir,{recursive:true});
const {outputFiles}=await build({absWorkingDir:root,alias:{'@':root},bundle:true,write:false,outdir:'out',jsx:'automatic',minify:true,stdin:{resolveDir:root,loader:'tsx',contents:`
import {createRoot} from 'react-dom/client';import {SwarmControl} from './components/SwarmControl';
const job={id:'1',title:'56 类元件判别 · 按仓复核',status:'running',concurrency:4,tasks:['散图 G · 仓 A','整板 · B001_TOP.json','散图 G · 仓 C','整板 · B004_TOP.json','料号冲突检查','汇总抽检记录'].map((text,i)=>({text,id:String(i),sessionId:i<4?'child-'+i:null,status:['completed','completed','running','interrupted','queued','queued'][i],result:i<2?'已整理待审清单，未写入标注。':'',live:i===2}))};
const state={enabled:true,maxConcurrency:8,jobs:[job]};
window.fetch=async(url,init)=>{const b=JSON.parse(init.body||'{}');if(b.action==='enable'||b.action==='disable')state.enabled=b.action==='enable';if(b.action==='pause'||b.action==='resume')job.status=b.action==='pause'?'paused':'running';if(b.action==='limit')job.concurrency=b.concurrency;return Response.json(state)};
createRoot(document.querySelector('main')).render(<SwarmControl sessionId="demo" onOpen={id=>document.querySelector('h3').textContent='模拟会话 · '+id} onInsert={t=>document.querySelector('#chat').value+=t}/>);`}});
const asset=ext=>outputFiles.find(f=>f.path.endsWith(ext)).text;
writeFileSync(dir+'preview.html',`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>模拟会话</title><style>body{--bg:#fff;--text:#202824;--text-muted:#67736f;--bg-hover:#f3f6f5;--accent:#147462;margin:0;color:var(--text);font:14px/1.7 system-ui;display:grid;grid-template-columns:220px 1fr 52px;height:100dvh}aside{padding:16px;background:#edf4f2}article{position:relative;min-width:0;display:flex;flex-direction:column}article p{background:#f2f5f4;width:fit-content;padding:12px;border-radius:8px;margin-left:auto}#chat{height:64px;margin:0 12px;border:1px solid #cbd5d0;border-radius:8px;padding:12px;font:inherit}nav{display:flex;align-items:center;padding:8px 16px;font-size:12px;gap:10px}[data-swarm-host]{position:absolute;inset:0;pointer-events:none;overflow:hidden} @media(max-width:600px){aside{display:none}body{grid-template-columns:1fr}}${asset('.css')}</style><aside>项目<br><br>56 类元件判别与校正</aside><article><div style="position:relative;flex:1;padding:12px"><p>按我们讨论的标准，每仓一个会话。</p><h3>跨仓复核 · 模拟</h3><div data-swarm-host="demo"></div></div><textarea id=chat></textarea><nav>Plan　 Extra　 Ultra <main></main></nav></article><aside></aside><script>${asset('.js').replaceAll('</script','<\\/script')}</script>`);
const browser=await chromium.launch({env:{...process.env,LD_LIBRARY_PATH:'/home/aoi/miniconda3/envs/agentSMark/lib'}});
try{for(const width of [1060,360]){
 const p=await browser.newPage({viewport:{width,height:780}});p.setDefaultTimeout(3000);let dialogs=0;p.on('dialog',d=>{dialogs++;d.dismiss()});await p.goto('file://'+dir+'preview.html');const click=name=>p.getByRole('button',{name,exact:true}).click();const shot=name=>p.screenshot({path:dir+name+width+'.png'});
 const orb=p.getByTitle('子会话进度');await orb.waitFor();assert.equal(await orb.innerText(),'2/6');await shot('orb');
 const b=await orb.boundingBox(),host=await p.locator('[data-swarm-host]').boundingBox();assert.ok(b.x>host.x+host.width-60);
 await p.mouse.move(b.x+20,b.y+20);await p.mouse.down();await p.mouse.move(1,1,{steps:8});await p.mouse.up();await p.waitForTimeout(100);
 assert.ok((await orb.boundingBox()).x>=host.x);await p.reload();await orb.waitFor();assert.ok(Math.abs((await orb.boundingBox()).x-host.x-10)<2);
 await orb.click();await shot('panel');assert.equal(await p.locator('section textarea').count(),0);
 await p.getByLabel('并发上限').selectOption('8');await p.waitForFunction(()=>document.querySelector('[aria-label="并发上限"]').value==='8');await click('暂停派发');await click('继续');await click('异常');assert.equal(await p.locator('details').count(),1);await click('带回主会话');assert.match(await p.locator('#chat').inputValue(),/@session:child-3/);await click('Swarm');await orb.waitFor({state:'hidden'});await click('Swarm');await orb.waitFor();assert.equal(dialogs,0);console.log(width,'passed');
}}finally{await browser.close()}
