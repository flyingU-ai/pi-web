import {dirname} from 'node:path';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import * as sessions from '@/lib/session-reader';
import type {SessionEntry} from '@/lib/types';
import {readSubagentRun} from '@/lib/subagents';
import {withWebAdmin,currentWebAdmin,fileIsUnder,resolveWebSessionDirAsync} from '@/lib/web-admin-scope';
import {command,transact,swarmEnabled,toggleSwarm,JobError,suffix} from '@/lib/workspace-jobs';
import {initialize,wake,swarmMaxConcurrency} from '@/lib/workspace-runner';
import {getRpcSession,getRunningRpcSessionIds} from '@/lib/rpc-manager';
import {isBuiltInSubagentsEnabled} from '@/lib/subagent-settings';

type Context={params:Promise<{id:string}>};
function handle(req:Request,ctx:Context){
  return withWebAdmin(req,async()=>{
    const {id}=await ctx.params;
    const dir=await resolveWebSessionDirAsync();
    const file=await sessions.resolveSessionPath(id);
    if(!currentWebAdmin()||!dir||!file||!fileIsUnder(file,dir))return Response.json({error:'会话不可用'},{status:404});
    try{
      const c=req.method==='POST'?await req.json().catch(()=>null):null;
      // Recheck the live owner after the last await; a cached path alone is not a session.
      const rpc=getRpcSession(id);
      const transient=!existsSync(file);
      const manager=transient?rpc?.inner.sessionManager:undefined;
      if((rpc&&rpc.sessionFile!==file)||(transient&&(!rpc?.isAlive()||!manager||manager.getSessionId()!==id||manager.getSessionFile()!==file)))
        return Response.json({error:'会话不可用'},{status:404});
      const maxConcurrency=swarmMaxConcurrency(id);
      if(req.method==='GET'&&!existsSync(file+suffix))return Response.json({enabled:false,jobs:[],maxConcurrency},{headers:{'Cache-Control':'private, no-store'}});
      initialize(file,id);
      if(req.method==='POST'){
        if(!c||!['enable','disable','create','pause','resume','limit'].includes(c.action))throw new JobError('操作不可用');
        if(!['disable','pause'].includes(c.action)&&!isBuiltInSubagentsEnabled())throw new JobError('代理功能已关闭');
        if(c.action==='enable'||c.action==='create'){
          const entries=manager?manager.getEntries() as unknown as SessionEntry[]:sessions.getSessionEntries(file);
          if(readSubagentRun(entries,id,file))throw new JobError('仅普通主会话可开启');
        }
        if(c.action==='enable'){
          if(manager)mkdirSync(dirname(file),{recursive:true,mode:0o700});
          toggleSwarm(file,id,true);
        }else if(c.action==='disable')toggleSwarm(file,id,false);
        else {
          if(c.action==='create'&&c.confirmed!==true)throw new JobError('请确认共享内容和目标');
          const header=manager?.getHeader();
          if(manager&&c.action==='create'&&header?.id!==id)throw new JobError('会话不可用');
          command(file,id,c,Date.now(),undefined,{context:c.context,trial:c.trial===true,maxConcurrency});
          if(manager&&c.action==='create'){
            // Like persistBashOnlySession: flush SDK entries once, without inventing a prompt.
            const lines=[header,...manager.getEntries()].map(entry=>JSON.stringify(entry));
            writeFileSync(file,lines.join('\n')+'\n',{flag:'wx',mode:0o600});
            (manager as unknown as {flushed:boolean}).flushed=true;
            sessions.cacheSessionPath(id,file);
            sessions.invalidateSessionListCache();
          }
          wake(file,id);
        }
      }
      const live=new Set(getRunningRpcSessionIds());
      const state=transact(file,id,(jobs,db)=>({enabled:swarmEnabled(db),jobs:jobs.filter(j=>j.shared).map(j=>({id:j.id,title:j.title,status:j.status,concurrency:j.concurrency,tasks:j.tasks.map(t=>({id:t.id,text:t.text,status:t.status,phase:t.phase,sessionId:t.sessionId,live:!!t.sessionId&&live.has(t.sessionId),result:t.result,error:t.error}))}))}));
      return Response.json({...state,maxConcurrency},{headers:{'Cache-Control':'private, no-store'}});
    }catch(e){return Response.json({error:e instanceof JobError?e.message:'Swarm 暂不可用'},{status:e instanceof JobError?400:503});}
  });
}
export {handle as GET,handle as POST};
