import test from 'node:test';
import assert from 'node:assert/strict';
import {createJiti} from 'jiti';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {claim,command,report} from './workspace-jobs.ts';
import {summarize} from './flywheel-summary.ts';
const {reviewCandidate}=await createJiti(import.meta.url).import('./flywheel-review.ts');
function setup(t){
  const root=mkdtempSync(join(tmpdir(),'flywheel-review-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const args=[join(root,'session'),'sid'];
  const role='pcba-class-calibration';
  const add=key=>command(...args,{action:'create',key,title:'job',concurrency:1,tasks:['one']},1,{source:{roles:[role]},assignments:[{role,warehouse:'A',image:'det_1.png',hash:'img'}]});
  add('first');return {args,add};
}
test('same parent cannot simultaneously lease same target and role across jobs',t=>{
  const {args,add}=setup(t);add('second');const lease=claim(...args,10);assert.ok(lease);assert.equal(claim(...args,11),undefined);
  report(...args,lease,{status:'completed',result:'{}'},20);assert.ok(claim(...args,21));
});
test('candidate review immutable across admin, stale attempts and repeated clicks',t=>{
  const {args}=setup(t);const lease=claim(...args,10);
  const review=(input={},admin='A')=>reviewCandidate(...args,admin,{taskId:lease.task.id,jobId:lease.jobId,attempt:1,hash:'img',decision:'retain',...input});
  assert.throws(()=>review());report(...args,lease,{status:'completed',result:'{}'},20);
  assert.throws(()=>review({attempt:0}));assert.throws(()=>review({hash:'changed'}));assert.throws(()=>review({},''));
  const job=review()[0];assert.deepEqual(review()[0],job);assert.throws(()=>review({},'B'));assert.throws(()=>review({decision:'reject'}));
  const r=summarize(job).report;assert.equal(r.retainedSamples,1);assert.equal(r.pending,0);assert.equal(r.p95CompletedTaskMs,10);
});
test('separate same-name files, reject is not a successful review',()=>{
  const tasks=['a','b'].map(warehouse=>({assignment:{warehouse,image:'a',role:'ocr-native'},status:'completed'}));tasks[0].review={decision:'reject'};
  const r=summarize({source:{roles:['ocr-native']},tasks}).report;
  assert.equal(r.samples,2);assert.equal(r.pending,1);assert.equal(r.rejected,1);assert.equal(r.retainedSamples,0);assert.equal(r.p95CompletedTaskMs,null);
});
