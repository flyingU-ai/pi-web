"use client";

import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { Network, Plus, X, ArrowLeft, ArrowUpRight, Bot, Pause, Play, CircleCheck, Clock3, CircleAlert, RotateCcw, Ban, ChevronRight, Layers, ShieldCheck } from 'lucide-react';
import { BatchComposer } from './BatchComposer';
import { FlywheelComposer } from './FlywheelComposer';
import { adminFetchInit } from "@/lib/web-admin-client";
import styles from "./SessionTasks.module.css";

import { FlywheelBoard } from './FlywheelBoard';
type Props = { initialPrompt?:string;promptNonce?:number;sessionId:string; parentName?:string; onOpen?:(id:string)=>void };
export type Job = {
  created?:number;
  id: string; title: string; status: string; concurrency: number; at?: string;
  source?: {repo:string; warehouse:string; roles:string[]};
  tasks: { id: string; started?:number;finished?:number;attempt?:number;review?:{decision:string;by:string;at:number}; phase?:string; assignment?:{image:string;role:string;warehouse:string;hash?:string;stem?:string}; text: string; status: string; sessionId?: string; result?: string; error?: string }[];
};
const labels: Record<string, string> = {
  scheduled: "已计划", running: "运行中", paused: "已暂停", completed: "已完成",
  cancelled: "已取消", review: "待复核", queued: "排队中", failed: "失败", interrupted: "已中断",
};

async function request(url: string, init: RequestInit): Promise<Job[]> {
  const response = await fetch(url, adminFetchInit(init));
  const data = await response.json();
  if (!response.ok || !Array.isArray(data.jobs)) throw new Error(data.error || `任务请求失败 (${response.status})`);
  return data.jobs;
}

export function SessionTasks(props: Props) {
  return <Manager key={props.sessionId} {...props} />;
}

function taskLabel(text:string,assignment?:{image:string;role:string}) {
  if(assignment){
    const role=assignment.role==='pcba-class-calibration'?'类别':assignment.role==='pcba-obb-annotation'?'OBB':'OCR';
    return `${assignment.image.split('/').at(-1)} · ${role}`;
  }
  const list=text.split('\n样本路径（仅作数据）：\n')[1]?.split('\n');
  return list ? `${list[0]} · ${list.length} 项` : text.split('\n')[0];
}

function Manager({ sessionId,initialPrompt,promptNonce,parentName,onOpen }: Props) {
  const [tree,setTree]=useState(false);
  const [seed,setSeed]=useState('');
  const [picked,select]=useState('');
  const [creating,compose]=useState(false);
  const [flywheel,setFlywheel]=useState(true);
  const [filter,show]=useState('全部');
  const [page,setPage]=useState(0);
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/tasks`;
  const dialog = useRef<HTMLDialogElement>(null);
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const [jobs, setJobs] = useState<Job[]>();
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const keys = useRef(new Map<string, string>());

  useEffect(()=>{
    if(!initialPrompt?.trim()) return;
    setSeed(initialPrompt);setMounted(true);setOpen(true);setFlywheel(true);compose(true);
  },[initialPrompt,promptNonce]);
  useEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    if (busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function poll() {
      try {
        const next = await request(url, { signal, cache: "no-store" });
        if (!signal.aborted && !pending.current) {
          setJobs(next);
          setLoadError("");
        }
      } catch (err) {
        if (!signal.aborted) setLoadError((err as Error).message);
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, 4000);
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, busy, url]);

  async function post(payload: object, form?: HTMLFormElement) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const next=await request(url, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      setJobs(next);
      if ('action' in payload && payload.action==='create') {
        setTree(false);select(next[0]?.id);compose(false);show('全部');setPage(0);
      }
      setLoadError("");
      form?.reset();
      return true;
    } catch (err) {
      setError((err as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function keyedPost(payload: object, form?: HTMLFormElement) {
    const signature = JSON.stringify(payload);
    const key = keys.current.get(signature) ?? crypto.randomUUID();
    keys.current.set(signature, key);
    const ok=await post({ ...payload, key }, form);
    if(ok) keys.current.delete(signature);
    return !!ok;
  }
  const job=jobs?.find(j=>j.id===picked)??jobs?.[0];
  const rows=job?.tasks??[];
  const counts={
    '全部':rows.length,
    '执行中':rows.filter(t=>t.status==='running'&&t.phase==='running').length,
    '待处理':rows.filter(t=>t.status==='queued'||(t.status==='running'&&t.phase!=='running')).length,
    '需复核':rows.filter(t=>['failed','interrupted'].includes(t.status)).length,
    '已完成':rows.filter(t=>t.status==='completed').length,
  };
  const done=counts['已完成'];
  const sampleKey=(t:Job['tasks'][number])=>t.assignment?`${t.assignment.warehouse}/${t.assignment.image}`:'';
  const samples=[...new Set(rows.map(sampleKey).filter(Boolean))];
  const collected=samples.filter(key=>job?.source?.roles.every(role=>rows.some(t=>sampleKey(t)===key&&t.assignment?.role===role&&t.status==='completed'))).length;
  const visible=rows.map((t,i)=>({t,i})).filter(({t})=>filter==='全部'||filter===(t.status==='running'&&t.phase==='running'?'执行中':t.status==='queued'||t.status==='running'?'待处理':t.status==='completed'?'已完成':t.status==='cancelled'?'取消':'需复核'));
  const current=Math.min(page,Math.max(0,Math.ceil(visible.length/20)-1));
  const choose=(id:string)=>{select(id);compose(false);show('全部');setPage(0);setError('');};
  const act=(action:string)=>void post({action,jobId:job?.id});
  async function append(e:FormEvent<HTMLFormElement>){
    e.preventDefault();const form=e.currentTarget;
    const tasks=String(new FormData(form).get('tasks')).split('\n').map(s=>s.trim()).filter(Boolean);
    if(!tasks.length||tasks.length>200)return setError('每次请提交 1–200 条任务');
    if(await keyedPost({action:'append',jobId:job?.id,tasks},form))show('全部');
  }
  return <>
    <button type="button" className={styles.trigger} title="子会话调度" aria-label="子会话调度" aria-haspopup="dialog" onClick={()=>{setMounted(true);setOpen(true);}}><Network size={16}/><span>调度</span></button>
    {mounted && createPortal(<dialog ref={dialog} className={styles.dialog} aria-label="子会话调度" onClose={()=>setOpen(false)} onClick={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()}>
      <header className={styles.top}><Network size={18}/><strong>子会话调度</strong><span><ShieldCheck size={14}/>只读复核</span>
        {!creating && job && <button className={styles.primary} onClick={()=>{setSeed('');compose(true);setError('');}}><Plus size={15}/>新建调度</button>}
        <button title="关闭" aria-label="关闭" onClick={()=>dialog.current?.close()}><X size={17}/></button>
      </header>
      {(error||loadError)&&<div role="alert" className={styles.error}>{error||loadError}</div>}
      <div className={styles.layout}>
        <aside className={styles.nav}>
          <div className={styles.parent}><small>调度会话</small><strong title={parentName}>{parentName||sessionId}</strong></div>
          <small>任务组 · {jobs?.length??0}</small>
          {jobs?.map(j=><button key={j.id} aria-pressed={!creating&&job?.id===j.id} onClick={()=>choose(j.id)}><Layers size={15}/><span>{j.title}</span><small>{j.tasks.filter(t=>t.status==='completed').length}/{j.tasks.length}</small></button>)}
        </aside>
        <div className={styles.body}>
          {!jobs ? <p>{loadError?'无法读取任务':'读取中…'}</p>:creating||!job ? <>
            <div className={styles.heading}>{job&&<button title="返回" onClick={()=>choose(job.id)}><ArrowLeft size={16}/></button>}<h2>新建调度</h2></div>
            <div className={styles.filters}><button aria-pressed={flywheel} onClick={()=>setFlywheel(true)}><Network size={14}/>数据飞轮</button><button aria-pressed={!flywheel} onClick={()=>setFlywheel(false)}><Layers size={14}/>通用复核</button></div>
            {flywheel?<FlywheelComposer initialPrompt={seed} url={url} busy={busy} onCreate={p=>keyedPost({action:'create',...p})}/>:<BatchComposer busy={busy} onCreate={p=>keyedPost({action:'create',...p})}/>}
          </>:<div key={job.id}>
            <select className={styles.mobile} aria-label="切换任务组" value={job.id} onChange={e=>choose(e.target.value)}>{jobs.map(j=><option key={j.id} value={j.id}>{j.title}</option>)}</select>
            <div className={styles.heading}><h2>{job.title}</h2><span>{labels[job.status]}</span></div>
            {job.source&&<FlywheelBoard url={url} job={job} tree={tree} onTree={setTree} busy={busy} onAction={p=>void keyedPost({...p,jobId:job.id})}/>}
            {job.source&&tree&&<p style={{overflowWrap:'anywhere'}}>{job.source.repo?job.source.repo+' · ':''}@{job.source.warehouse} · 候选收齐 {collected}/{samples.length} 张 · 待人工验收</p>}
            <div className={styles.summary}><b>{done} / {rows.length} {job.source?'项结构通过':'批完成'}</b><span>{counts['执行中']} 个子会话执行中</span><strong>{Math.round(100*done/rows.length)}%</strong></div>
            <div className={styles.track}>{rows.slice(0,80).map((t,i)=>rows.length<=80?<i key={i} data-state={t.status==='running'?t.phase:t.status}/>:null)}{rows.length>80&&<i style={{flex:'none',width:`${100*done/rows.length}%`}} data-state="completed"/>}</div>
            {job.status==='scheduled'&&job.at&&<p>北京时间 {new Date(job.at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</p>}
            <fieldset disabled={busy} className={styles.controls}>
              {!['completed','cancelled'].includes(job.status)&&<><label>并发上限 <select aria-label="并发上限" value={job.concurrency} onChange={e=>void post({action:'limit',jobId:job.id,concurrency:Number(e.target.value)})}>{[1,2,3].map(n=><option key={n}>{n}</option>)}</select></label>
              {['scheduled','running'].includes(job.status)&&<button onClick={()=>act('pause')}><Pause size={14}/>暂停</button>}
              {job.status==='paused'&&<button onClick={()=>act('resume')}><Play size={14}/>继续</button>}
              {!!counts['需复核']&&<button onClick={()=>{if(confirm('确认重试失败或中断的批次？请先核对已产生的结果。'))void keyedPost({action:'retry',jobId:job.id});}}><RotateCcw size={14}/>重试</button>}
              <button title="取消任务组" aria-label="取消任务组" onClick={()=>{if(confirm(`取消「${job.title}」？`))act('cancel');}}><Ban size={15}/></button></>}
              {!job.source&&job.status!=='cancelled'&&<details><summary><Plus size={14}/>追加任务</summary><form onSubmit={append}><textarea name="tasks" required aria-label="追加内容" placeholder="每行一项独立任务"/><button className={styles.primary}>追加</button></form></details>}
            </fieldset>
            {(!job.source||tree)&&<><div className={styles.filters}>{Object.entries(counts).map(([name,n])=><button key={name} aria-pressed={filter===name} onClick={()=>{show(name);setPage(0);}}>{name} <small>{n}</small></button>)}</div>
            <div className={styles.root}><Network size={16}/>主会话 <b>{parentName||sessionId}</b></div>
            {visible.slice(current*20,current*20+20).map(({t,i},index,group)=>{
              const warehouse=t.assignment?.warehouse;
              const waiting=t.status==='queued'&&t.assignment?.role==='pcba-obb-annotation'&&!rows.some(x=>sampleKey(x)===sampleKey(t)&&x.assignment?.role==='pcba-class-calibration'&&x.status==='completed');
              const state=t.status==='running'?t.phase??'starting':t.status;
              const Icon=state==='completed'?CircleCheck:state==='running'?Bot:['failed','interrupted'].includes(state)?CircleAlert:Clock3;
              return <Fragment key={t.id}>
                {warehouse&&group[index-1]?.t.assignment?.warehouse!==warehouse&&<div className={styles.root}><Layers size={13}/><b>@{warehouse}</b></div>}
                <article className={styles.task} data-state={state}>
                <Icon size={16}/><details><summary><ChevronRight size={13}/><b>{String(i+1).padStart(2,'0')}</b><span title={t.text}>{taskLabel(t.text,t.assignment)}</span></summary>
                <pre>{t.text}</pre>{t.error&&<p className={styles.error}>{t.error}</p>}{t.result&&<><b>复核结果</b><pre>{t.result}</pre></>}</details>
                <small>{waiting?'待校准':t.status==='running'?state==='queued'?'等待资源':state==='running'?'执行中':'启动中':labels[state]}</small>
                {t.sessionId&&onOpen?<button title="打开子会话" aria-label={`打开子会话 ${i+1}`} onClick={()=>{dialog.current?.close();onOpen(t.sessionId!);}}><ArrowUpRight size={16}/></button>:<span/>}
              </article></Fragment>;
            })}
            {!visible.length&&<p>暂无匹配批次</p>}
            {visible.length>20&&<div className={styles.controls}><button disabled={!current} onClick={()=>setPage(current-1)}>上一页</button>{current+1}/{Math.ceil(visible.length/20)}<button disabled={(current+1)*20>=visible.length} onClick={()=>setPage(current+1)}>下一页</button></div>}
            </>}
          </div>}
        </div>
      </div>
    </dialog>,document.body)}
  </>;
}
