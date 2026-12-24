import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../", import.meta.url));
const media = new URL("../../media/pi-web-v4/", import.meta.url);
const capture = process.env.TASKS_PREVIEW === "1";

function fixture() {
  const jobs = [{ id: 'demo', title: '元件标注一致性复核', status: 'running', concurrency: 3, tasks: [
    { id:'1',text:'A01 · 检查元件类别与料号对应关系',status:'completed',result:'已核对 20 条记录，2 条类别冲突。',sessionId:'child'},
    { id:'2',text:'A02 · 检查重复标注',status:'completed',sessionId:'c2'},
    { id:'3',text:'A03 · 复核缺失的引脚标注',status:'running',phase:'running',sessionId:'c3'},
    { id:'4',text:'A04 · 复核焊盘坐标',status:'running',phase:'running',sessionId:'c4'},
    { id:'5',text:'A05 · 核对器件数量',status:'running',phase:'queued',sessionId:'c5'},
    { id:'6',text:'A06 · 检查丝印记录',status:'interrupted',error:'会话中断，请核实已有结果。'},
    { id:'7',text:'A07 · 检查标注完整性',status:'queued'},
  ] },{id:'old',title:'OCR 记录检查',concurrency:1,status:'completed',tasks:[{id:'8',text:'清单复核',status:'completed'}]}];
  if(location.hash!=='#test'){
    const roles=['pcba-class-calibration','pcba-obb-annotation'];
    const tasks=Array.from({length:8},(_,i)=>({id:String(i),text:roles[i%2],attempt:1,started:10000,finished:i<2?15000:undefined,
      assignment:{warehouse:i<4?'zyd_431_1130':'示例仓',stem:'B001_TOP',role:roles[i%2],image:`det_${1+Math.floor(i/2)%2}.png`},
      result:i===0?'模拟 · 电阻，表面可见 102 标记':i===1?'模拟 · body × 1':undefined,
      sessionId:i<3||i===6?'child-'+i:undefined,status:i<2?'completed':i===2||i===6?'running':i===4?'interrupted':'queued',phase:i===2||i===6?'running':undefined,error:i===4?'Worker 租约过期，请核实结果':undefined}));
    jobs.unshift({id:'flywheel',title:'跨仓元件复核 · 模拟',status:'running',concurrency:2,source:{warehouse:'zyd_431_1130 · @示例仓',roles},tasks});
  }
  window.posts = [];
  window.reads = 0;
  window.fetch = async (url, init) => {
    if(url.endsWith('/propose'))return Response.json({title:'跨仓元件复核',warehouses:['@zyd_431_1130/','@示例仓/'],goal:'obb',ocr:false,repo:'',concurrency:2});
    if (url !== "/api/sessions/a%2Fb/tasks" || init.credentials !== "same-origin") throw Error(url);
    if (init.method === "POST") {
      const body = JSON.parse(init.body);
      if(body.action==='preview'){
        const c=document.createElement('canvas');c.width=180;c.height=130;const g=c.getContext('2d');
        for(const [color,x,y,w,h] of [['#26584e',0,0,180,130],['#d4b778',25,36,130,58],['#bbbfc0',30,40,120,50],['#323436',49,40,82,50]]){g.fillStyle=color;g.fillRect(x,y,w,h);}
        g.font='18px sans-serif';g.fillStyle='white';g.fillText('102',74,71);g.font='11px sans-serif';g.fillText('DEMO',8,16);
        return new Response(await new Promise(resolve=>c.toBlob(resolve)));
      }
      if(body.action==='inspect')return Response.json({checks:body.flow.warehouses.map(warehouse=>({warehouse,stem:'B001_TOP',count:2,issue:''})),snapshot:'demo',count:8});
      window.posts.push(body);
      if (window.fail) return Response.json({ error: "请求失败" }, { status: 503 });
      const job = jobs.find(j => j.id === body.jobId);
      const tasks = body.flow ? body.flow.warehouses.flatMap((warehouse,w)=>[1,2].flatMap((n)=>body.flow.roles.map((role,i)=>({
        id:crypto.randomUUID(),text:`${warehouse} · ${role} · det_${n}.png`,assignment:{warehouse,role,image:`det_${n}.png`},status:w===0&&n===1?'completed':!i&&n===2?'running':'queued',phase:!i&&n===2?'running':undefined,
        attempt:1,started:10000,finished:!w&&n===1?15000:undefined,result:!w&&n===1?(i?'模拟 · body × 1':'模拟 · 电阻，表面可见 102 标记'):undefined,
        sessionId:!i||(!w&&n===1)?`demo-${w}-${n}-${i}`:undefined,
      })))) : body.tasks?.map(text => ({ text, id: crypto.randomUUID(), status: "queued" }));
      switch (body.action) {
        case 'review':job.tasks.find(t=>t.id===body.taskId).review={by:'demo',at:Date.now(),decision:body.decision};break;
        case "create": jobs.unshift({ ...body, source:body.flow?{...body.flow,warehouse:body.flow.warehouses.join(' · ')}:undefined,tasks, id: body.key, status: body.at ? "scheduled" : "running" }); break;
        case "append": job.tasks.push(...tasks); break;
        case "limit": job.concurrency = body.concurrency; break;
        case "pause": job.status = "paused"; break;
        case "resume": job.status = "running"; break;
        case "cancel": job.status = "cancelled"; break;
        case 'retry':for(const t of job.tasks)if((!body.taskId||body.taskId===t.id)&&t.status==='interrupted'){t.status='queued';delete t.error;}job.status = "running"; break;
      }
    } else window.reads++;
    return Response.json({ jobs });
  };
}

async function preview() {
  const { outputFiles } = await build({
    absWorkingDir: root, bundle: true, write: false, minify: true, jsx: "automatic", outdir: "out",
    alias: { "@": root }, define: { "process.env.NODE_ENV": '"production"' },
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import {createRoot} from 'react-dom/client';
      import {SessionTasks} from './components/SessionTasks';
      createRoot(document.querySelector('main')).render(<SessionTasks sessionId="a/b" parentName="AOI 数据复核 · 12 月" onOpen={id=>document.querySelector('output').textContent=id}/>);
      window.addEventListener('load',()=>requestAnimationFrame(()=>document.querySelector('main button')?.click()));` },
  });
  const text = ext => outputFiles.find(f => f.path.endsWith(ext)).text;
  const css = readFileSync(root + "app/globals.css", "utf8");
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>任务管理 · 离线预览</title><style>${css.slice(css.indexOf(":root,"), css.indexOf("html.dark,"))}
    *{box-sizing:border-box;margin:0;padding:0;border:0}body{font:14px system-ui;background:var(--bg-panel);padding:12px}
    button,input,textarea{font:inherit}pre{font-family:inherit}${text(".css")}</style><main></main><output></output>
    <script>(${fixture})();${text(".js").replaceAll("</script", "<\\/script")}</script></html>`;
}

test("SessionTasks: isolated desktop and mobile interactions", async t => {
  const html = await preview();
  const browser = await chromium.launch({ env: { ...process.env, LD_LIBRARY_PATH: [process.env.LD_LIBRARY_PATH, "/home/aoi/miniconda3/envs/agentSMark/lib"].filter(Boolean).join(":") } });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 960, height: 800 }, locale: "zh-CN", timezoneId: "America/New_York" });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  if (capture) {
    mkdirSync(media, { recursive: true });
    const file = new URL("preview.html", media);
    writeFileSync(file, html);
    await page.goto(file.href+'#test');
  } else {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto("https://tasks.test/#test");
  }
  const click = name => page.getByRole("button", { name, exact: true }).click();
  const input = name => page.locator(`[name=${name}]`).first();
  const posts = () => page.evaluate(() => window.posts);
  const shot = async name => {
    assert.ok(await page.locator("dialog > div").last().evaluate(el => el.scrollWidth <= el.clientWidth));
    if (capture) await page.screenshot({ path: fileURLToPath(new URL(name + ".png", media)) });
  };
  await page.getByText('2 个子会话执行中').waitFor();await shot('desktop');
  await click('执行中 2');assert.equal(await page.locator('article').count(),2);
  await click('待处理 2');await page.getByText('等待资源',{exact:true}).waitFor();assert.equal(await page.locator('article').count(),2);
  await click('全部 7');
  await page.setViewportSize({width:360,height:780});await shot('mobile');
  await page.locator('article summary').first().click();await page.getByText(/已核对 20/).waitFor();
  await click('打开子会话 1');assert.equal(await page.locator('output').textContent(),'child');
  await page.clock.install();
  await click('子会话调度');
  const reads = () => page.evaluate(() => window.reads);
  const before = await reads();
  await page.clock.fastForward(4100);
  assert.equal(await reads(), before + 1);
  await click("关闭");
  await page.waitForFunction(() => !document.querySelector("dialog").open);
  await page.clock.fastForward(5000);
  assert.equal(await reads(), before + 1);
  await click('子会话调度');
  await page.getByLabel('并发上限').selectOption('2');
  await page.waitForFunction(()=>window.posts.length===1);
  assert.equal((await posts())[0].concurrency,2);
  await click('新建调度');await click('填入飞轮示例');await click('父会话拟单');await click('核验 stem.json 与裁图');await page.getByText('确认启动 · 8 项').waitFor();await shot('flywheel-mobile');
  await page.setViewportSize({width:1080,height:900});await shot('flywheel');
  await page.setViewportSize({width:360,height:780});await click('通用复核');await click('逐行独立任务');await page.getByLabel('独立任务',{exact:true}).fill('检查 A\n检查 B');await page.getByText(/2 条任务/).waitFor();await click('按清单分批');await click('填入示例');await shot('mobile-create');
  await page.setViewportSize({width:1080,height:820});await shot('create');
  await page.getByLabel('定时启动').check();await page.getByLabel('北京时间').fill('2030-01-01T09:30');
  const keys = new Set();
  async function retrySubmission(name, action) {
    for (const fail of [true, false]) {
      await page.evaluate(value => { window.fail = value; }, fail);
      if (action === "retry") page.once("dialog", d => d.accept());
      await click(name);
      await page.getByText("请求失败").waitFor({ state: fail ? "visible" : "hidden" });
    }
    const [first, second] = (await posts()).slice(-2);
    assert.equal(first.action, action);
    assert.ok(first.key && !keys.has(first.key));
    keys.add(first.key);
    assert.deepEqual(second, first);
    return first;
  }
  const created=await retrySubmission('启动调度','create');
  assert.equal(created.tasks.length,3);assert.equal(created.concurrency,2);
  assert.equal(created.at,'2030-01-01T01:30:00.000Z');
  await page.getByText("追加任务").first().click();
  await page.getByLabel("追加内容").first().fill("c\n".repeat(200));
  assert.equal((await retrySubmission("追加", "append")).tasks.length, 200);
  await page.locator('aside button').filter({hasText:'元件标注'}).click();
  page.once('dialog',d=>d.dismiss());await click('重试');assert.equal((await posts()).length,5);
  await retrySubmission('重试','retry');
  for(const [name,action] of [['暂停','pause'],['继续','resume'],['取消任务组','cancel']]){
    if(action==='cancel')page.once('dialog',d=>d.accept());await click(name);
    assert.equal((await posts()).at(-1).action,action);
  }
  await click('新建调度');await click('数据飞轮');await click('填入飞轮示例');await click('父会话拟单');await click('核验 stem.json 与裁图');await click('确认启动 · 8 项');
  await page.getByText(/候选收齐 1\/4/).waitFor();
  await page.setViewportSize({width:1080,height:850});await shot('candidates');
  await page.getByRole('button',{name:'待审',exact:true}).first().click();
  await page.getByAltText('候选原图').evaluate(img=>img.decode());await shot('review');
  page.once('dialog',d=>d.accept());await click('退回');await page.getByText('已退回').waitFor();
  await click('异常 1');await page.getByText('已退回').waitFor();
  const downloaded=page.waitForEvent('download');await click('下载候选报告');assert.match((await downloaded).suggestedFilename(),/flywheel-.*json/);
  await click('样本 4');await page.setViewportSize({width:360,height:780});await shot('candidates-mobile');
  await click('Worker');assert.equal(await page.locator('article').count(),8);
  assert.ok(await page.getByText('待校准',{exact:true}).count());await shot('worker-mobile');
  if(capture){
    await page.goto(new URL('preview.html',media).href);
    await page.getByText('跨仓元件复核 · 模拟').first().waitFor({state:'attached'});await page.getByText('候选收齐 1/4 张').waitFor();await shot('candidates-mobile');
    await page.setViewportSize({width:1080,height:850});await shot('candidates');
    await page.getByRole('button',{name:'待审',exact:true}).first().click();await page.getByAltText('候选原图').evaluate(img=>img.decode());await shot('review');
  }
  assert.deepEqual(errors, []);
});
