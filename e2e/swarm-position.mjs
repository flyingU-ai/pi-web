import {build} from 'esbuild';
import {chromium} from 'playwright';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../',import.meta.url));
const {outputFiles}=await build({absWorkingDir:root,alias:{'@':root},bundle:true,write:false,outdir:'out',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},stdin:{resolveDir:root,loader:'tsx',contents:`
import {createRoot} from 'react-dom/client';import {SwarmControl} from './components/SwarmControl';import {ChatInput} from './components/ChatInput';import {I18nProvider} from './hooks/useI18n';
window.fetch=async(url,init)=>Response.json({enabled:!!init?.body,jobs:[]});
const noop=()=>{};
createRoot(document.querySelector('main')).render(<I18nProvider><ChatInput onSend={noop} onAbort={noop} modelList={[]} modelNames={{}} queuedMessages={{steering:[],followUp:[]}} slashCommands={[]} availableThinkingLevels={[]} onPlanToggle={noop} onPlanAdd={noop} onPlanRemove={noop} onUltraToggle={noop} ultraOn swarmControl={<SwarmControl sessionId="test" onOpen={noop} onInsert={noop}/>}/></I18nProvider>);`}});
const browser=await chromium.launch({env:{...process.env,LD_LIBRARY_PATH:'/home/aoi/miniconda3/envs/agentSMark/lib'}});
try{for(const width of [780,360]){
 const page=await browser.newPage({viewport:{width,height:600}});page.setDefaultTimeout(3000);
 await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<main></main>'}));await page.goto('https://test.invalid/');
 await page.addStyleTag({content:readFileSync(root+'app/globals.css','utf8').replace(/^@import .*$/gm,'')+outputFiles.find(f=>f.path.endsWith('.css')).text});
 await page.addScriptTag({content:outputFiles.find(f=>f.path.endsWith('.js')).text});
 const button=page.getByRole('button',{name:'Swarm'});await button.waitFor();
 const prev=await button.evaluate(b=>[b.previousElementSibling?.textContent,b.previousElementSibling?.getBoundingClientRect().right,b.getBoundingClientRect().left,b.getBoundingClientRect().right]);
 assert.equal(prev[0],'Ultra');assert.ok(prev[1]<=prev[2]&&prev[3]<=width);
 await page.locator('main').screenshot({path:root+'../media/swarm-session/input-'+width+'.png'});
 await button.click();await page.getByTitle('收起').click();await page.getByTitle('子会话进度').waitFor();console.log(width,'passed');
}}finally{await browser.close()}
