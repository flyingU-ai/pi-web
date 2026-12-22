import {existsSync} from 'node:fs';
import {resolveSessionPath,getSessionEntries} from '@/lib/session-reader';
import {readSubagentRun} from '@/lib/subagents';
import {withWebAdmin,currentWebAdmin,fileIsUnder,resolveWebSessionDirAsync} from '@/lib/web-admin-scope';
import {command,transact,swarmEnabled,toggleSwarm,JobError,suffix} from '@/lib/workspace-jobs';
import {initialize,wake,swarmMaxConcurrency} from '@/lib/workspace-runner';
import {getRunningRpcSessionIds} from '@/lib/rpc-manager';
import {isBuiltInSubagentsEnabled} from '@/lib/subagent-settings';

type Context={params:Promise<{id:string}>};
function handle(req:Request,ctx:Context){
  return withWebAdmin(req,async()=>{
    const {id}=await ctx.params;
    const dir=await resolveWebSessionDirAsync();
    const file=await resolveSessionPath(id);
    if(!currentWebAdmin()||!dir||!file||!existsSync(file)||!fileIsUnder(file,dir))return Response.json({error:'会话不可用'},{status:404});
    try{
      const maxConcurrency=swarmMaxConcurrency(id);
      if(req.method==='GET'&&!existsSync(file+suffix))return Response.json({enabled:false,jobs:[],maxConcurrency},{headers:{'Cache-Control':'private, no-store'}});
      initialize(file,id);
      if(req.method==='POST'){
        const c=await req.json().catch(()=>null);
        if(!c||!['enable','disable','create','pause','resume','limit'].includes(c.action))throw new JobError('操作不可用');
        if(!['disable','pause'].includes(c.action)&&!isBuiltInSubagentsEnabled())throw new JobError('代理功能已关闭');
        if(c.action==='enable'){
          if(readSubagentRun(getSessionEntries(file),id,file))throw new JobError('仅普通主会话可开启');
          toggleSwarm(file,id,true);
        }else if(c.action==='disable')toggleSwarm(file,id,false);
        else {
          if(c.action==='create'&&c.confirmed!==true)throw new JobError('请确认共享内容和目标');
          command(file,id,c,Date.now(),undefined,{context:c.context,trial:c.trial===true,maxConcurrency});wake(file,id);
        }
      }
      const live=new Set(getRunningRpcSessionIds());
      const state=transact(file,id,(jobs,db)=>({enabled:swarmEnabled(db),jobs:jobs.filter(j=>j.shared).map(j=>({id:j.id,title:j.title,status:j.status,concurrency:j.concurrency,tasks:j.tasks.map(t=>({id:t.id,text:t.text,status:t.status,phase:t.phase,sessionId:t.sessionId,live:!!t.sessionId&&live.has(t.sessionId),result:t.result,error:t.error}))}))}));
      return Response.json({...state,maxConcurrency},{headers:{'Cache-Control':'private, no-store'}});
    }catch(e){return Response.json({error:e instanceof JobError?e.message:'Swarm 暂不可用'},{status:e instanceof JobError?400:503});}
  });
}
export {handle as GET,handle as POST};
