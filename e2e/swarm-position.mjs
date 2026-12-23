import {build} from 'esbuild';
import {chromium} from 'playwright';
import {mkdtempSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
const dir=mkdtempSync(tmpdir()+'/swarm-position-')+'/';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../',import.meta.url));
const {outputFiles}=await build({absWorkingDir:root,alias:{'@':root},bundle:true,write:false,outdir:'out',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"','process.env.NEXT_PUBLIC_SWARM_V41':'"1"'},stdin:{resolveDir:root,loader:'tsx',contents:`
import {createRoot} from 'react-dom/client';import {SwarmControl,SwarmSurface,useSwarmAnchor} from './components/SwarmControl';import {ChatInput} from './components/ChatInput';import {I18nProvider} from './hooks/useI18n';
import {useState} from 'react';
let enabled=false;window.ensures=0;window.currentRequests=0;window.fetch=async(url,init)=>{
 const body=JSON.parse(init?.body||'{}');
 if(url==='/api/swarm/overview')return Response.json({active:0,unread:0,groups:[]});
 window.currentRequests++;
 if(!url.startsWith('/api/sessions/test/swarm'))throw Error(url);
 if(body.action)enabled=body.action!=='disable';
 if(url.endsWith('/draft')){window.draftBody=body;return Response.json({context:body.selection||'先抽样',targets:['仓 A','仓 B']});}
 return Response.json({enabled,maxConcurrency:8,jobs:[]});
};
const noop=()=>{};
function Anchor(){return <div ref={useSwarmAnchor()} style={{height:360}}/>;}
function Fixture(){
 const [id,ready]=useState();
 const [extra,setExtra]=useState(false),[ultra,setUltra]=useState(true);
 return <I18nProvider><SwarmSurface admin="alice" sessionId={id} onOpen={noop}><Anchor/><ChatInput onSend={noop} onAbort={noop} modelList={[]} modelNames={{}} queuedMessages={{steering:[],followUp:[]}} slashCommands={[]} availableThinkingLevels={[]} onPlanToggle={noop} onPlanAdd={noop} onPlanRemove={noop} onExtraToggle={setExtra} extraOn={extra} onUltraToggle={setUltra} ultraOn={ultra} swarmSessionId={id} selectedContext={innerWidth===780?'意图：A，结论：B':undefined} swarmControl={<SwarmControl sessionId={id} ensureNewSession={async()=>{window.ensures++;return 'test'}} onReady={ready} onDispatch={sid=>window.dispatched=sid} onOpen={noop} onInsert={noop}/>}/></SwarmSurface></I18nProvider>;
}
createRoot(document.querySelector('main')).render(<Fixture/>);
`}});
const browser=await chromium.launch({env:{...process.env,LD_LIBRARY_PATH:'/home/aoi/miniconda3/envs/agentSMark/lib'}});
try{for(const width of [780,360,320]){
 const page=await browser.newPage({viewport:{width,height:600}});page.setDefaultTimeout(3000);
 await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<main style="position:relative"></main>'}));await page.goto('https://test.invalid/');
 await page.addStyleTag({content:readFileSync(root+'app/globals.css','utf8').replace(/^@import .*$/gm,'')+outputFiles.find(f=>f.path.endsWith('.css')).text});
 await page.addScriptTag({content:outputFiles.find(f=>f.path.endsWith('.js')).text});
 const button=page.getByRole('button',{name:'Swarm'});await button.waitFor();
 const modes=['Plan','Extra','Ultra','Swarm'].map(name=>page.getByRole('button',{name,exact:true}));
 const boxes=await Promise.all(modes.map(b=>b.boundingBox()));
 for(const [i,b] of boxes.entries()){
   assert.ok(b&&b.x>=0&&b.x+b.width<=width);
   if(i)assert.ok(boxes[i-1].x+boxes[i-1].width<=b.x&&Math.abs(boxes[0].y-b.y)<3);
 }
 const [,extra,ultra]=modes;
 if(width<=360){const more=await page.getByRole('button',{name:'More controls'}).boundingBox();assert.ok(boxes[3].x+boxes[3].width<=more.x);}
 await page.locator('main').screenshot({path:dir+'input-'+width+'.png'});
 await page.getByTitle('子会话进度').click();
 await page.getByRole('button',{name:/注册.*S1/}).waitFor();
 for(const name of ['异常','当前会话','全部任务'])await page.getByRole('tab',{name}).click();
 await page.getByTitle('刷新').click();
 await page.getByTitle('收起').click();
 assert.deepEqual(await page.evaluate(()=>[window.ensures,window.currentRequests]),[0,0]);
 await extra.click();await ultra.click();
 assert.equal(await extra.getAttribute('aria-pressed'),'true');
 assert.equal(await ultra.getAttribute('aria-pressed'),'false');
 await ultra.click();await button.click();
 await page.locator('[aria-label="Swarm"][aria-pressed=true]').waitFor();
 for(const mode of [extra,ultra,button])assert.equal(await mode.getAttribute('aria-pressed'),'true');
 await page.getByTitle('子会话进度').click();await page.getByTitle('收起').click();await page.getByTitle('子会话进度').waitFor(); const chat=page.locator('main textarea').last();await chat.fill('/swarm 按父会话标准分仓');if(width<=360)await page.getByRole('button',{name:'Send',exact:true}).click();else await chat.press('Enter');await page.getByLabel('Swarm 分工单').waitFor();await page.locator('main').screenshot({path:dir+'draft-'+width+'.png'});await page.getByText('先试一个',{exact:true}).click();await page.getByLabel('Swarm 分工单').waitFor({state:'hidden'}); await page.waitForFunction(()=>window.dispatched==='test');
 assert.equal(await extra.getAttribute('aria-pressed'),'true');
 await extra.click();await page.getByRole('button',{name:'Turn Extra off'}).click();
 assert.equal(await extra.getAttribute('aria-pressed'),'false');
 for(const mode of [ultra,button])assert.equal(await mode.getAttribute('aria-pressed'),'true');
 assert.equal(await page.evaluate(()=>window.ensures),1);
 assert.equal(await page.evaluate(()=>window.draftBody.selection),width===780?'意图：A，结论：B':undefined);console.log(width,'passed',dir);
}}finally{await browser.close()}
