import { existsSync } from 'node:fs';
import { resolveSessionPath } from '@/lib/session-reader';
import { fileIsUnder,resolveWebSessionDirAsync,withWebAdmin } from '@/lib/web-admin-scope';
import { command,JobError,suffix,transact,type Command } from '@/lib/workspace-jobs';
import { initialize,stopJob,wake } from '@/lib/workspace-runner';
import { isBuiltInSubagentsEnabled } from '@/lib/subagent-settings';

type Context={params:Promise<{id:string}>};
function handle(req:Request,ctx:Context,write:boolean){
  return withWebAdmin(req,async()=>{
    const {id}=await ctx.params;
    const file=await resolveSessionPath(id);
    const dir=await resolveWebSessionDirAsync();
    if(!file || !existsSync(file) || (dir&&!fileIsUnder(file,dir)))return Response.json({error:'Session not found'},{status:404});
    try{
      if(!write && !existsSync(file+suffix)) return Response.json({jobs:[]});
      initialize(file,id);
      if(!write) return Response.json({jobs:transact(file,id,j=>j)});
      const body:Command=await req.json().catch(()=>null);
      if(!body || typeof body.action!=='string')throw new JobError('Invalid command');
      if(!isBuiltInSubagentsEnabled() && !['cancel','pause'].includes(body.action))throw new JobError('Subagents disabled');
      if(body.action==='review'||body.action==='preview'){
        const {currentWebAdmin,warehouseRoot}=await import('@/lib/web-admin-scope');
        const {adminCodeHome}=await import('@/lib/admin-workspaces');
        const {verifySource}=await import('@/lib/flywheel-candidates');
        const admin=currentWebAdmin();
        const job=transact(file,id,jobs=>jobs.find(j=>j.id===body.jobId));
        const a=job?.tasks.find(t=>'taskId' in body&&t.id===body.taskId)?.assignment;
        if(!admin||!a||!job?.source)throw new JobError('候选不可用');
        const image=await verifySource(job.source,a,adminCodeHome(admin),warehouseRoot()).catch(()=>{throw new JobError('原图或标注版本已变，请重新核验');});
        if(body.action==='preview')return new Response(new Uint8Array(image),{headers:{'Content-Type':'image/png','Cache-Control':'private, no-store'}});
        const {reviewCandidate}=await import('@/lib/flywheel-review');
        return Response.json({jobs:reviewCandidate(file,id,currentWebAdmin(),body)});
      }
      let flow;
      if('flow' in body){
        if(!['create','inspect'].includes(body.action)||body.tasks)throw new JobError('无效的飞轮操作');
        const {prepareFlow}=await import('@/lib/flywheel-candidates');
        const {adminCodeHome}=await import('@/lib/admin-workspaces');
        const {currentWebAdmin,warehouseRoot}=await import('@/lib/web-admin-scope');
        const admin=currentWebAdmin();
        if(!admin)throw new JobError('请先登录工作台');
        try{flow=await prepareFlow(body.flow as import('@/lib/flywheel-candidates').FlowRequest,adminCodeHome(admin),warehouseRoot());}
        catch{throw new JobError('未准入：请核对仓名、可选算法仓 manifest 和范围（最多 150 个角色任务）');}
        if(body.action==='inspect')return Response.json({checks:flow.checks,snapshot:flow.snapshot,roles:flow.source.roles,count:flow.assignments.length});
        if(!('snapshot' in body)||body.snapshot!==flow.snapshot||flow.checks.some(c=>c.issue)||!flow.assignments.length)throw new JobError('范围已变或粗标未通过，请重新核验');
        body.tasks=flow.assignments.map(a=>`${a.warehouse} · ${a.role} · ${a.image}`);
      }
      const jobs=command(file,id,body,Date.now(),flow);
      if(body.action==='cancel')stopJob(body.jobId!);
      wake(file,id);
      return Response.json({jobs});
    }catch(e){return Response.json({error:e instanceof JobError?e.message:'Task storage unavailable'},{status:e instanceof JobError?400:503});}
  });
}
export function GET(req:Request,ctx:Context){return handle(req,ctx,false);}
export function POST(req:Request,ctx:Context){return handle(req,ctx,true);}
