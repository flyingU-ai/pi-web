import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

const roles = ['pcba-class-calibration','pcba-obb-annotation','ocr-native'] as const;
type Role = typeof roles[number];
import { DatabaseSync } from 'node:sqlite';
export type FlowRequest = {repo?:string;warehouses:string[];roles:Role[];limit:number;stem?:string;scope:string};
export type Source = {repo:string;warehouse:string;warehouses:string[];manifest:string;roles:Role[];scope:string};
export type Assignment = {role:Role;image:string;hash:string;width:number;height:number;warehouse:string;coarseHash:string;detHash:string;stem:string};
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const clean=(s:string)=>s.replace(/^@/,'').replace(/\/$/,'');
function valid(s:string){return s.length<=400 && s.split('/').every(p=>/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(p));}
async function bytes(root:string,name:string,max:number){
  const base=await realpath(root), file=join(base,name);
  if(!valid(name)||!file.startsWith(base+sep)||await realpath(file)!==file)throw Error('invalid path');
  const info=await stat(file);
  if(!info.isFile()||info.size>max)throw Error('invalid file');
  return readFile(file);
}
async function firstBoard(pool:string,warehouse:string){
  const base=await realpath(pool),file=join(base,warehouse,'db/annotation.sqlite');
  if(await realpath(file)!==file)throw Error('仓索引路径不符');
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const row=db.prepare('SELECT sample_id FROM ann_samples ORDER BY sample_id LIMIT 1').get();
    return String(row?.sample_id??'').split(':').at(-1)!;
  }finally{db.close();}
}
export async function prepareFlow(input:FlowRequest,home:string,pool:string){
  const repo=clean(input.repo||'').replace(/^code\/home\//,'');
  if(!pool||!Array.isArray(input.warehouses)||!input.warehouses.length||input.warehouses.length>8||!Array.isArray(input.roles)||input.roles.some(r=>!roles.includes(r))||!Number.isInteger(input.limit)||input.limit<1||input.limit>50||typeof input.scope!=='string'||input.scope.length>2000)throw Error('invalid source');
  const warehouses=[...new Set(input.warehouses.map(clean))];
  if(warehouses.some(w=>!valid(w)||w.includes('/')||w==='code'))throw Error('invalid warehouse');
  let manifest='';
  if(repo){
    if(!home||!valid(repo))throw Error('算法仓无效');
    const raw=await bytes(home,repo+'/manifest.json',1024*1024);
    const stage=JSON.parse(raw.toString()).flywheel?.stages?.['3_label_review'];
    if(!stage?.ledger||!(stage.review||stage.prefill))throw Error('missing label review');
    manifest=hash(raw);
  }
  const selected=roles.filter(r=>input.roles.includes(r)||(r===roles[0]&&input.roles.includes(roles[1])));
  const source:Source={repo,warehouse:warehouses.join(' · @'),warehouses,manifest,roles:selected,scope:input.scope};
  const assignments:Assignment[]=[];
  const checks:{warehouse:string;stem:string;count:number;issue:string}[]=[];
  for(const warehouse of warehouses){
    let stem=input.stem?.trim().replace(/\.json$/,'')||'';
    let issue='仓索引不可用或没有板';
    try{
      stem=stem||await firstBoard(pool,warehouse);
      if(!valid(stem)||stem.includes('/'))throw Error();
      issue='缺少有效粗标，请先完成 AOI 转换与入仓';
      const raw=await bytes(pool,`${warehouse}/data/${stem}/${stem}.json`,32*1024*1024);
      const doc=JSON.parse(raw.toString());
      if(doc.sample_id!==stem||!Array.isArray(doc.objects)||!doc.objects.length)throw Error();
      const coarseHash=hash(raw),pending:Assignment[]=[];
      const ids=new Set<number>();
      for(const obj of doc.objects.slice(0,input.limit)){
        issue='粗框、裁图身份或裁图状态未通过';
        if(!Number.isSafeInteger(obj.id)||obj.id<0||ids.has(obj.id)||!Array.isArray(obj.bbox)||obj.bbox.length<5||!obj.bbox.every(Number.isFinite)||obj.bbox[2]<=0||obj.bbox[3]<=0||!['ready','cropped'].includes(obj.refine_status)||obj.crop_ref?.detection_id!==obj.id||obj.crop_ref?.need_recrop)throw Error();
        ids.add(obj.id);
        const image=`data/${stem}/assets/refineDets/det_${obj.id}.png`;
        const detRaw=await bytes(pool,warehouse+'/'+image.replace(/\.png$/,'.json'),1024*1024);
        const det=JSON.parse(detRaw.toString());
        issue='已有人工或 L2 结果，已保护该范围';
        if([obj,det].some(v=>v.l2_saved||v.parts_count||v.parts?.length||v.human||v.source==='human'||v.annotated_by)||det.objects?.length)throw Error();
        issue='粗框、裁图身份或裁图状态未通过';
        if(det.detection_id!==obj.id||det.name!==obj.name||det.label!==obj.label||det.need_recrop||![obj.crop_ref.bbox,det.bbox].every(box=>Array.isArray(box)&&box.length===obj.bbox.length&&box.every((v,i)=>Number.isFinite(v)&&Math.abs(v-obj.bbox[i])<=1e-6)))throw Error();
        const b=await bytes(pool,warehouse+'/'+image,8*1024*1024);
        if(b.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||b.toString('ascii',12,16)!=='IHDR')throw Error();
        const width=b.readUInt32BE(16),height=b.readUInt32BE(20);
        if(!width||!height||Math.max(width,height)>4096)throw Error();
        if(obj.crop_ref.out_w!==width||obj.crop_ref.out_h!==height)throw Error();
        const digest=hash(b),detHash=hash(detRaw);
        for(const role of selected)pending.push({role,image,warehouse,stem,coarseHash,detHash,hash:digest,width,height});
      }
      checks.push({warehouse,stem,count:ids.size,issue:''});assignments.push(...pending);
    }catch{checks.push({warehouse,stem,count:0,issue});}
  }
  if(assignments.length>150)throw Error('超过试点容量');
  const snapshot=hash(Buffer.from(JSON.stringify({source,assignments,checks})));
  return {source,assignments,checks,snapshot};
}
export async function verifySource(source:Source,a:Assignment,home:string,pool:string){
  if(!a.coarseHash||!a.warehouse||hash(await bytes(pool,a.warehouse+'/'+a.image.replace(/\.png$/,'.json'),1024*1024))!==a.detHash||(source.repo&&hash(await bytes(home,source.repo+'/manifest.json',1024*1024))!==source.manifest)||hash(await bytes(pool,`${a.warehouse}/data/${a.stem}/${a.stem}.json`,32*1024*1024))!==a.coarseHash)throw Error('输入已变化，请重新创建调度');
  const image=await bytes(pool,a.warehouse+'/'+a.image,8*1024*1024);
  if(hash(image)!==a.hash)throw Error('输入已变化，请重新创建调度');
  return image;
}
export function promptFor(source:Source,a:Assignment,pool:string){
  const template=a.role===roles[0]?'proposed_category_id: 整数 0–56（26 保留），proposed_name: 标准类别名称':a.role===roles[1]?'parts: [{kind:"body"|"foot"|"pad",points:[[x,y],[x,y],[x,y],[x,y]]}]，原图像素，局部左上顺时针，逐件逐脚目视判边，不用算法':'lines: [{text:"可见文字",box:[x1,y1,x2,y2]}]，原图像素';
  return `只读候选标注。先 read ${join(pool,'.agent/pi-web/skills',a.role,'SKILL.md')}；必须亲自 read 单目标无框原图 ${join(pool,a.warehouse,a.image)}。只读规范及该原图，不读旧标、预测、其他会话；不写盘。无法读取、无法满足技能要求、目标歧义或不确定即返回 {"review":true}。只返回 JSON，字段 role="${a.role}", hash="${a.hash}", evidence=目视依据, ${template}。`;
}
export function checkCandidate(a:Assignment,raw:string){
  if(raw.length>32000)throw Error('候选过长');
  const c=JSON.parse(raw);
  const inRange=(v:number,n:number)=>Number.isFinite(v)&&v>=0&&v<=n;
  if(!c||c.review||c.role!==a.role||c.hash!==a.hash||typeof c.evidence!=='string'||!c.evidence.trim())throw Error('缺少目视依据或样本不匹配');
  if(a.role===roles[0]&&(!Number.isInteger(c.proposed_category_id)||c.proposed_category_id<0||c.proposed_category_id>56||c.proposed_category_id===26||typeof c.proposed_name!=='string'||!c.proposed_name.trim()))throw Error('类别不合法');
  if(a.role===roles[1]){
    if(!Array.isArray(c.parts)||c.parts.filter((p:{kind:string})=>p.kind==='body').length!==1)throw Error('本体数量不符');
    for(const p of c.parts){
      if(!['body','foot','pad'].includes(p.kind)||!Array.isArray(p.points)||p.points.length!==4)throw Error('部位类型或点数不符');
      for(let i=0;i<4;i++){
        const [x,y]=p.points[i],[u,v]=p.points[(i+1)%4],[m,n]=p.points[(i+2)%4];
        if(!inRange(x,a.width)||!inRange(y,a.height)||(u-x)*(n-v)-(v-y)*(m-u)<=0||Math.abs((u-x)*(m-u)+(v-y)*(n-v))>0.025*Math.hypot(u-x,v-y)*Math.hypot(m-u,n-v))throw Error('旋转框越界、点序或夹角异常');
      }
    }
  }
  if(a.role===roles[2]){
    if(!Array.isArray(c.lines)||!c.lines.length)throw Error('无可核实丝印');
    for(const line of c.lines){const [x,y,u,v]=line.box;if(!Array.isArray(line.box)||line.box.length!==4||typeof line.text!=='string'||!line.text.trim()||!inRange(x,a.width)||!inRange(u,a.width)||!inRange(y,a.height)||!inRange(v,a.height)||x>=u||y>=v)throw Error('OCR 字段异常');}
  }
  return JSON.stringify(c,null,2);
}
