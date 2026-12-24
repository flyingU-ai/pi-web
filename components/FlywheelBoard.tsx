import {useEffect,useState} from 'react';
import {Check,Download,Network,RotateCcw,X,Table2} from 'lucide-react';
import {adminFetchInit} from '@/lib/web-admin-client';
import {summarize,exceptional,pending} from '../lib/flywheel-summary';
import type {Job} from './SessionTasks';
import s from './FlywheelBoard.module.css';

type Task=Job['tasks'][number];
type Props={job:Job;url:string;tree:boolean;onTree:(v:boolean)=>void;busy:boolean;onAction:(p:object)=>void};
const stage=(r:string)=>r==='pcba-class-calibration'?'类别':r==='pcba-obb-annotation'?'OBB':'OCR';
function label(t:Task,group:Task[]){
  if(t.review)return t.review.decision==='retain'?'已保留':'已退回';
  if(exceptional(t))return '异常';
  if(pending(t))return '待审';
  if(t.status==='running')return t.phase==='running'?'执行中':t.phase==='queued'?'等资源':'启动中';
  if(t.status==='cancelled')return '取消';
  return t.assignment?.role==='pcba-obb-annotation'&&group.some(x=>x.assignment?.role==='pcba-class-calibration'&&x.status!=='completed')?'待校准':'排队';
}
function Candidate({task,url,job,busy,onAction}:Props&{task:Task}){
  const [src,setSrc]=useState('');const [ready,setReady]=useState(false);const [error,fail]=useState(false);
  const id=task.id,jobId=job.id;
  useEffect(()=>{
    const controller=new AbortController();let blob='';
    fetch(url,adminFetchInit({method:'POST',signal:controller.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'preview',jobId,taskId:id})}))
      .then(r=>{if(!r.ok)throw Error();return r.blob();}).then(b=>{if(!controller.signal.aborted){blob=URL.createObjectURL(b);setSrc(blob);}})
      .catch(()=>{if(!controller.signal.aborted)fail(true);});
    return ()=>{controller.abort();if(blob)URL.revokeObjectURL(blob);};
  },[url,id,jobId]);
  const decide=(decision:string)=>{if(confirm(`确定${decision==='retain'?'保留':'退回'}此候选？记录不可覆盖，不写正式标注。`))onAction({action:'review',taskId:id,hash:task.assignment?.hash,attempt:task.attempt,decision});};
  let result=task.result;
  try{if(result)result=JSON.stringify(JSON.parse(result),null,2);}catch{/* plain text */}
  return <div className={s.detail}>
    {error?<small>原图不可用，请重新核验</small>:src?<img alt="候选原图" src={src} onLoad={()=>setReady(true)} onError={()=>fail(true)}/>:<small>核验原图中…</small>}
    <div><b>{task.assignment?.role}</b><pre>{task.error||result||task.text}</pre>
    {task.review?<small>{task.review.by} · {new Date(task.review.at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}</small>:job.status!=='cancelled'&&pending(task)&&result?<fieldset disabled={!ready||error||busy}><button onClick={()=>decide('retain')}><Check size={14}/>保留候选</button><button onClick={()=>decide('reject')}><X size={14}/>退回</button></fieldset>:exceptional(task)&&job.status!=='cancelled'&&<button disabled={busy||(task.attempt??0)>=3} onClick={()=>{if(confirm('核对已有结果后仅重试这一项？'))onAction({action:'retry',taskId:id});}}><RotateCcw size={14}/>单项重试</button>}
    </div></div>;
}
export function FlywheelBoard(props:Props){
  const {job,tree,onTree}=props;
  const [filter,set]=useState('样本');const [picked,pick]=useState('');
  const {samples,report:r}=summarize(job);
  const roles=job.source!.roles;
  const rows=samples.filter(g=>filter==='样本'||g.some(filter==='待审'?pending:exceptional));
  function download(){
    const a=document.createElement('a');a.download=`flywheel-${job.id}.json`;a.href=URL.createObjectURL(new Blob([JSON.stringify(r,null,2)],{type:'application/json'}));a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
  }
  return <section className={s.board}>
    <div className={s.nav}>{['样本','待审','异常'].map((name,i)=><button key={name} aria-pressed={!tree&&name===filter} onClick={()=>{onTree(false);set(name);pick('');}}>{!i&&<Table2 size={14}/>}{name} {[r.samples,r.pending,r.errors+r.rejected][i]}</button>)}
      <button aria-pressed={tree} onClick={()=>onTree(true)}><Network size={14}/>Worker</button>
      <button title="下载候选报告" aria-label="下载候选报告" onClick={download}><Download size={15}/></button></div>
    {!tree&&<><div className={s.metrics}><span>候选收齐 {r.collected}/{r.samples} 张</span><span>整图保留 {r.retainedSamples}</span><span>任务 P95 {r.p95CompletedTaskMs===null?'暂无':`${(r.p95CompletedTaskMs/1000).toFixed(1)}s`}</span></div>
    <div className={s.list}>
      <div className={s.row}><small>仓 / 目标</small>{roles.map(role=><small key={role}>{stage(role)}</small>)}</div>
      {rows.map(group=>{
        const a=group[0].assignment!;const t=group.find(t=>t.id===picked);
        return <div key={group[0].id}><div className={s.row}>
          <div title={a.image}><b>{a.image.split('/').pop()}</b><small>{a.warehouse} · {a.stem}</small></div>
          {roles.map(role=>{const cell=group.find(x=>x.assignment?.role===role);return cell?<button key={role} data-tone={exceptional(cell)?'alert':cell.status} aria-pressed={cell.id===picked} onClick={()=>pick(cell.id===picked?'':cell.id)}>{label(cell,group)}</button>:<small key={role}>缺失</small>;})}
        </div>{t&&<Candidate key={t.id} {...props} task={t}/>}</div>;
      })}
      {!rows.length&&<small>没有匹配的样本</small>}
    </div></>}
  </section>;
}
