import assert from 'node:assert/strict';
import { test } from 'node:test';
import { packReviewBatch } from './agent-review-v05.mjs';

test('shares the full-review contract and queues oversized material for ranged reading',()=>{
  const items=[{id:'long',state:'PENDING_GPT_REVIEW'},{id:'brief',state:'PENDING_GPT_REVIEW'},
    {id:'held',state:'PENDING_GPT_REVIEW'}];
  const queue={list:()=>items,heldPages:task=>task.id==='held'?[1]:[],
    packet:id=>({bvid:id,title:id,parts:[1,2],rubric:'criteria',taxonomy:'category',dimensions:[],schema:{}}),
    progress:()=>[{page:1,state:'COMPLETE'},{page:2,state:'PENDING'}],
    material:task=>[{page:1,duration:20,segments:[{text:task.id==='long'?'x'.repeat(1000):'evidence'}]}]};
  const result=packReviewBatch(queue,'test',300);
  assert.equal(result.oversize_task,'long');
  assert.deepEqual(result.tasks.map(task=>task.task_id),['brief']);
  assert.deepEqual(result.tasks[0].pending_pages,[2]);
  assert.equal(result.contract.rubric,'criteria');
  assert.equal(result.tasks[0].rubric,undefined);
});
