import {event,JobError,transact} from './workspace-jobs';

export function reviewCandidate(file:string,sid:string,admin:string,input:Record<string,unknown>){
  return transact(file,sid,(jobs,db)=>{
    const job=jobs.find(j=>j.id===input.jobId);
    const task=job?.tasks.find(t=>t.id===input.taskId);
    const decision=input.decision;
    if(!admin||!job?.source||job.status==='cancelled'||!task?.assignment||task.status!=='completed'||!task.result||
       task.attempt!==input.attempt||task.assignment.hash!==input.hash||!input.hash||
       (decision!=='retain'&&decision!=='reject'))throw new JobError('候选不可复核或版本已变化');
    const reviewed=task as typeof task & {review?:{decision:string;by:string;at:number;attempt:number}};
    if(reviewed.review){
      if(reviewed.review.decision===decision&&reviewed.review.by===admin)return jobs;
      throw new JobError('已有复核记录，请刷新');
    }
    reviewed.review={decision,by:admin,at:Date.now(),attempt:task.attempt};
    event(db,job,'review:'+decision,task);
    return jobs;
  });
}
