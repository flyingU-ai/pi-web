// Run after npm run build. Temporary local-only server, no live accounts/LLM/SMTP.
import { chromium } from 'playwright';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = mkdtempSync(join(tmpdir(), 'swarm-v41-test-'));
const shots = join(root, '../media/swarm-v41');
const prod = join(temp, 'code/tester/home/agentSMark-astra/media/prod413');
const sessions = join(temp, 'accounts');
for (const d of [shots, prod, join(temp,'pool'), join(temp,'agent'),join(sessions,'tester/pi'),join(sessions,'tester2/pi')]) mkdirSync(d,{recursive:true});
const sample = status => {
  const items = Object.fromEntries(Array.from({length:413},(_,i)=>[i+1,i<181?'VERIFIED':i<196?'NEEDS_REVIEW':i<198?'PROOF_MISMATCH':'PENDING']));
  writeFileSync(join(prod,'progress.json'),JSON.stringify({status, pid:42,items}));
  writeFileSync(join(prod,'health.json'),JSON.stringify({pid:42,lock_pid:42,status,at:Date.now()/1000,alerts:[]}));
};
const probe = createServer(); probe.listen(0,'127.0.0.1'); await once(probe,'listening');
const port = probe.address().port; probe.close(); await once(probe,'close');
const base = `http://127.0.0.1:${port}`;
let child, browser;
async function start() {
  child = spawn(process.execPath,[join(root,'node_modules/next/dist/bin/next'),'start','-p',String(port),'-H','127.0.0.1'],{
    cwd:root,stdio:['ignore','ignore','inherit'],env:{HOME:temp,PATH:process.env.PATH,NODE_ENV:'production',TZ:'Asia/Shanghai',NEXT_TELEMETRY_DISABLED:'1',
      PI_WEB_SESSIONS_ROOT:sessions,PI_WEB_CODE_ZONES_ROOT:join(temp,'code'),PI_CODING_AGENT_DIR:join(temp,'agent'),ANNOTATION_WORKSPACE_ROOT:join(temp,'pool')},
  });
  for(let i=0;i<80;i++) {
    if(child.exitCode!==null) throw Error('preview startup failed');
    const response=await fetch(base+'/api/swarm/overview').catch(()=>null);
    if(response){assert.ok(!response.ok);return;}
    await delay(250);
  }
  throw Error('preview timeout');
}
async function stop() {
  if(child && child.exitCode===null && !child.signalCode){const exit=once(child,'exit');child.kill('SIGTERM');await exit;}
}
async function pageFor(user,width) {
  const p=await browser.newPage({viewport:{width,height:800},locale:'zh-CN'});
  p.setDefaultTimeout(8000);
  const errors=[];
  p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
  await p.context().route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort());
  await p.context().addCookies(['aoi_admin','aoi_leaf'].map(name=>({name,value:user,url:base})));
  await p.goto(base+'/?admin='+user,{waitUntil:'domcontentloaded'});
  const panel = p.locator('[data-swarm-global]');
  await panel.getByTitle('子会话进度').click();
  await panel.getByRole('tab',{name:'全部任务'}).click();
  assert.equal(errors.length,0);
  return {p,panel};
}
try {
  sample('RUNNING');await start();
  browser=await chromium.launch({env:{...process.env,LD_LIBRARY_PATH:process.env.SWARM_CHROMIUM_LIBS || process.env.LD_LIBRARY_PATH || ''}});
  const {p,panel}=await pageFor('tester',1200);
  await panel.getByRole('button',{name:/注册精细标注/}).click();
  await panel.getByText(/批次验收 181\/413/).waitFor();
  assert.equal(await panel.getByRole('checkbox').isChecked(),false);
  await panel.locator('section').first().screenshot({path:join(shots,'desktop.png')});
  await panel.getByRole('tab',{name:'异常'}).click();
  await panel.getByRole('button',{name:'确认已读'}).click();
  await panel.getByText('已读',{exact:true}).waitFor();
  await p.context().close();
  sample('BLOCKED'); await delay(16500);
  const state = async () => {
    const r = await fetch(base+'/api/swarm/overview',{headers:{cookie:'aoi_admin=tester'}});
    assert.equal(r.status,200);return r.json();
  };
  assert.equal((await state()).subscription.sample.status,'BLOCKED');
  await stop();sample('FINISHED_WITH_REVIEW');await start();
  for(let i=0;i<20 && (await state()).subscription.sample.status!=='FINISHED_WITH_REVIEW';i++)await delay(250);
  assert.equal((await state()).subscription.sample.status,'FINISHED_WITH_REVIEW');
  const other=await pageFor('tester2',360);
  await other.panel.getByText('S0 未开启').waitFor();
  assert.equal(await other.panel.getByText(/批次验收/).count(),0);
  await other.p.context().close();
  const mobile=await pageFor('tester',360);
  await mobile.panel.getByText('批次结束，仍需复核').waitFor();
  const dock=mobile.panel.locator('section').first();
  assert.ok(await dock.evaluate(e=>e.scrollWidth<=e.clientWidth+1 && e.getBoundingClientRect().right<=window.innerWidth));
  await dock.screenshot({path:join(shots,'mobile.png')});
  await mobile.panel.getByRole('tab',{name:'异常'}).click();
  await mobile.panel.getByText('已解除',{exact:true}).first().waitFor();
  await dock.screenshot({path:join(shots,'alerts.png')});
  await mobile.panel.getByRole('tab',{name:'全部任务'}).click();
  await mobile.panel.getByRole('button',{name:'解除监督',exact:true}).click();
  await mobile.panel.getByRole('button',{name:/确认解除/}).click();
  await mobile.panel.getByText('S0 未开启').waitFor();
  assert.equal((await state()).subscription,undefined);
  assert.deepEqual(readdirSync(join(sessions,'tester/pi')).filter(name=>name.endsWith('.jsonl')),[]);
  console.log('PASS built AppShell desktop/mobile, idle browser, server restart, account isolation, unregister, no new sessions');
} finally {
  await browser?.close(); await stop(); rmSync(temp,{recursive:true,force:true});
}
