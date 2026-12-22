import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {claim,command,recover,report,transact,JobError} from './workspace-jobs.ts';

const cal='pcba-class-calibration',obb='pcba-obb-annotation',ocr='ocr-native';
function item(role,image='a.png',warehouse='one') {
  return {role,image,warehouse,hash:'same',coarseHash:'coarse',width:10,height:10};
}
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'flow-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'root.jsonl'),sid='root';
  return {
    create(assignments){
      const source={repo:'repo',warehouse:'one',manifest:'manifest',roles:[...new Set(assignments.map(a=>a.role))]};
      const tasks=assignments.map(a=>a.role);
      return command(file,sid,{action:'create',key:'create',title:'flow',concurrency:3,tasks},0,{source,assignments})[0].id;
    },
    take:()=>claim(file,sid),view:()=>transact(file,sid,j=>j[0]),restart:()=>recover(file,sid),
    finish:(lease,status='completed')=>report(file,sid,lease,{status}),
    retry:jobId=>command(file,sid,{action:'retry',jobId,key:'retry'})
  };
}

test('reject missing or mismatched calibration atomically; OCR alone is valid',t=>{
  const {create,take}=setup(t);
  for(const other of [[],[item(cal,'b.png')],[item(cal,'a.png','two')],[{...item(cal),hash:'other'}]])
    assert.throws(()=>create([item(obb),...other]),JobError);
  create([item(ocr)]);
  assert.equal(take().task.assignment.role,ocr);
});

for(const status of ['failed','interrupted']) test(`${status} calibration gates only its own OBB until successful retry`,t=>{
  const {create,take,finish,restart,view,retry}=setup(t);
  const other=status==='failed'?['b.png']:['a.png','two'];
  const id=create([item(obb),item(cal),item(obb,...other),item(cal,...other),item(ocr)]);
  const first=take();
  assert.deepEqual(first.task.assignment,item(cal));
  if(status==='interrupted') restart(); else finish(first,status);
  const second=take(),text=take();
  assert.deepEqual(second.task.assignment,item(cal,...other));
  assert.equal(text.task.assignment.role,ocr);
  assert.equal(take(),undefined);
  finish(second);
  const boxes=take();
  assert.deepEqual(boxes.task.assignment,item(obb,...other));
  finish(boxes);finish(text);
  assert.equal(view().status,'review');
  assert.equal(view().tasks[0].attempt,0);
  retry(id);
  const next=take();
  assert.equal(next.task.attempt,2);
  assert.equal(finish(first),false);
  assert.equal(take(),undefined);
  finish(next);
  const last=take();
  assert.deepEqual(last.task.assignment,item(obb));
  assert.equal(last.task.attempt,1);
  finish(last);
  assert.equal(view().status,'completed');
});
