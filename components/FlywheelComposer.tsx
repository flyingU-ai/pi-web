"use client";
import {useEffect,useRef,useState} from 'react';
import { Sparkles, Check, Search, FilePenLine, ArrowRight, Play } from 'lucide-react';
import {adminFetchInit} from '@/lib/web-admin-client';
import s from './FlywheelComposer.module.css';

type Draft={title:string;repo:string;warehouses:string[];goal:'coarse'|'class'|'obb';ocr:boolean;scope:string;concurrency:number};
type Preview={checks:{warehouse:string;stem:string;count:number;issue:string}[];snapshot:string;count:number};
const example='核对 @zyd_431_1130/ 和 @示例仓/ 各首板前 2 件的 stem.json 粗标，先校准类别，再做 OBB，开 2 路并发。';
const empty:Draft={title:'元件候选复核',repo:'',warehouses:[],goal:'class',ocr:false,scope:'',concurrency:1};
export function FlywheelComposer({busy,onCreate,url,initialPrompt=''}:{busy:boolean;url:string;initialPrompt?:string;onCreate:(p:object)=>Promise<boolean>}){
  const [text,write]=useState(initialPrompt.trim());const [draft,set]=useState<Draft>();const [preview,show]=useState<Preview>();
  const [stem,board]=useState('');const [limit,max]=useState<number|''>('');const [loading,start]=useState(false);const [error,warn]=useState('');
  const roles=draft?.goal==='coarse'?[]:['pcba-class-calibration',...(draft?.goal==='obb'?['pcba-obb-annotation']:[]),...(draft?.ocr?['ocr-native']:[])];
  const flow={warehouses:draft?.warehouses.filter(Boolean),repo:draft?.repo||'',scope:text,stem,limit,roles};
  const autoSent=useRef(false);
  const [accepted,accept]=useState(false);
  const validLimit=typeof limit==='number'&&Number.isInteger(limit)&&limit>=1&&limit<=50;
  const needsReview=text!==example;
  function invalidate(){show(undefined);accept(false);warn('');}
  function change(p:Partial<Draft>){invalidate();set({...draft!,...p});}
  useEffect(()=>{
    const prompt=initialPrompt.trim();
    if(!prompt||autoSent.current||loading)return;
    autoSent.current=true;
    write(prompt);set(undefined);
    void ask('propose',prompt);
  },[initialPrompt,loading]);
  async function ask(action:'propose'|'inspect',prompt=text){
    start(true);warn('');show(undefined);
    if(action==='propose'){
      accept(false);
      const counts=Array.from(prompt.matchAll(/前\s*(\d+)\s*(?:件|个)/g));
      max(counts.length===1?Number(counts[0][1]):'');
      board(prompt.match(/(?:板名|stem)\s*[:：=]\s*([\p{L}\p{N}_.-]+)/iu)?.[1]??'');
    }
    try{
      const res=await fetch(url+(action==='propose'?'/propose':''),adminFetchInit({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(action==='propose'?{text:prompt}:{action,flow})}));
      const data=await res.json();if(!res.ok)throw Error(data.error||'无法核验');
      if(action==='inspect')show(data);else set(data);
    }catch(e){
      if(action==='propose'){
        set({...empty,warehouses:[],goal:'coarse'});
        warn('父会话暂不可用，当前是本地草稿，请核对范围');
      }else warn((e as Error).message);
    }finally{start(false);}
  }
  return <div className={s.form}><fieldset disabled={busy||loading}>
    <div className={s.row}><strong>描述调度需求</strong><button onClick={()=>{write(example);set(undefined);show(undefined);warn('');}}><FilePenLine size={14}/>填入飞轮示例</button></div>
    <textarea aria-label="调度需求" rows={3} maxLength={2000} value={text} onChange={e=>{write(e.target.value);set(undefined);show(undefined);warn('');}} placeholder="核对 @zyd_431_1130/ 首板前 10 件粗标，再做类别校准和 OBB"/>
    {loading&&<small role="status">{draft?'正在核验…':'父会话正在拟单…'}</small>}
    {!draft?<button className={s.submit} disabled={!text.trim()} onClick={()=>void ask('propose')}><Sparkles size={15}/>父会话拟单</button>:<>
      <div className={s.row}><strong>{draft.title}</strong><small>只读试点 · 不写 GT</small></div>
      <div className={s.plan}>
        <strong>AOI 粗标核验{roles.length>0&&<><ArrowRight size={14}/>类别校准</>}{draft.goal==='obb'&&<><ArrowRight size={14}/>OBB 盲标</>}{roles.includes('ocr-native')&&' + 并行 OCR'}</strong>
        <div>数据仓：{flow.warehouses?.join('、')||'待填写'}{flow.repo&&` · 算法仓：${flow.repo}`}</div>
        <div>每仓{stem?`指定板 ${stem}`:'索引首板'} · {validLimit?`按 objects 顺序取前 ${limit} 件`:'请在参数中填写前 1–50 件'} · {draft.concurrency} 路并发</div>
        <small>仅执行上述范围，不自动应用多板、筛选、跳号等条件。</small>
      </div>
      <details className={s.params}><summary>调整执行参数</summary>
      <div className={s.roots}><label>数据仓（逗号分隔）<input value={draft.warehouses.join(',')} onChange={e=>change({warehouses:e.target.value.split(/[,，]/).map(x=>x.trim())})}/></label>
      <label>算法仓（可选）<input value={draft.repo||''} onChange={e=>change({repo:e.target.value.trim()})} placeholder="不绑定"/></label></div>
      <div className={s.row}><label className={s.name}>板名（空则每仓首板）<input placeholder="stem" value={stem} onChange={e=>{board(e.target.value);invalidate();}}/></label>
      <label>每仓前 N 件<input type="number" min={1} max={50} placeholder="1–50" value={limit} onChange={e=>{max(e.target.value===''?'':Number(e.target.value));invalidate();}}/></label>
      <label>并发<select value={draft.concurrency} onChange={e=>change({concurrency:Number(e.target.value)})}>{[1,2,3].map(n=><option key={n}>{n}</option>)}</select></label></div>
      <div className={s.row}><label>目标阶段<select value={draft.goal} onChange={e=>change({goal:e.target.value as Draft['goal']})}><option value="coarse">核验粗标</option><option value="class">类别校准</option><option value="obb">OBB 精标</option></select></label>
      <div className={s.roles}><label><input type="checkbox" checked={draft.ocr} disabled={!roles.length} onChange={e=>change({ocr:e.target.checked})}/>并行 OCR</label></div></div>
      </details>
      {needsReview&&<div className={s.roles}><label><input type="checkbox" disabled={!validLimit||!flow.warehouses?.length} checked={accepted} onChange={e=>{accept(e.target.checked);show(undefined);}}/>我确认仅按上述范围执行</label></div>}
      {!preview?<button className={s.submit} disabled={!flow.warehouses?.length||!validLimit||(needsReview&&!accepted)} onClick={()=>void ask('inspect')}><Search size={14}/>核验 stem.json 与裁图</button>:<>
        {preview.checks.map(c=><div className={s.row} key={c.warehouse}><strong>{!c.issue&&<Check size={14}/>}{c.warehouse}</strong><small>{c.stem} · {c.issue||`${c.count} 件`}</small></div>)}
        {preview.count>0&&preview.checks.every(c=>!c.issue)?<button className={s.submit} onClick={()=>void onCreate({title:draft.title,concurrency:draft.concurrency,flow,snapshot:preview.snapshot})}><Play size={14}/>确认启动 · {preview.count} 项</button>:<button onClick={()=>void ask('inspect')}>重新核验</button>}
      </>}
    </>}
    {error&&<span role="alert" className={s.error}>{error}</span>}
  </fieldset></div>;
}
