import type {Job} from '../components/SessionTasks';
type Row=Job['tasks'][number];
export function exceptional(t:Row){return t.status==='failed'||t.status==='interrupted'||t.review?.decision==='reject';}
export function pending(t:Row){return t.status==='completed'&&!t.review;}
export function summarize(job:Job){
  const groups=new Map<string,Row[]>();
  const durations:number[]=[];
  for(const t of job.tasks){
    if(!t.assignment)continue;
    const key=[t.assignment.warehouse??job.source?.warehouse,t.assignment.image,t.assignment.hash].join('/');
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key)!.push(t);
    if(t.started!=null&&t.finished!=null&&t.finished>=t.started&&t.status==='completed')durations.push(t.finished-t.started);
  }
  durations.sort((a,b)=>a-b);
  const samples=[...groups.values()];
  const complete=samples.filter(rows=>job.source?.roles.every(r=>rows.some(t=>t.assignment?.role===r&&t.status==='completed')));
  const report={schema:'flywheel.candidate.v1',jobId:job.id,title:job.title,created:job.created,status:job.status,
    samples:samples.length,collected:complete.length,retainedSamples:complete.filter(rows=>rows.every(t=>t.review?.decision==='retain')).length,
    pending:job.tasks.filter(pending).length,rejected:job.tasks.filter(t=>t.review?.decision==='reject').length,
    errors:job.tasks.filter(t=>['failed','interrupted'].includes(t.status)).length,
    p95CompletedTaskMs:durations[Math.ceil(durations.length*.95)-1]??null,
    tasks:job.tasks.map(({id,assignment,sessionId,attempt,status,started,finished,review,error})=>({id,assignment,sessionId,attempt,status,started,finished,review,error}))};
  return {samples,report};
}
