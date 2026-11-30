import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPipeline } from './pipeline-v04.mjs';
import { readExampleTaxonomy, taxonomySnapshot } from './taxonomy-v05.mjs';
import { classifyJevPreview, runJevPreview } from './jev-preview-v05.mjs';

const snapshot=taxonomySnapshot(readExampleTaxonomy());
const task={task_id:'first',bvid:'BV1qVxi68EtY',title:'GPT 工具迁移实战',author:'author',
  subtitles:[{start:0,end:20,text:'迁移测试和实际操作'},{start:20,end:27,text:'不应发出'}]};
const answer=(route,probability,topic='topic_01_01',belongs=0.95)=>new Response(JSON.stringify({
  model:'jev-1.14.0',answers:{
    relevance:{type:'choice',choice:route,probabilities:{[route]:probability}},
    topic:{type:'choice',choice:topic,probabilities:{[topic]:belongs}},
  },
}));

test('uses TypeSafe Choice with the frozen taxonomy and sends only bounded preview evidence',async()=>{
  const outcome=await classifyJevPreview(task,snapshot,{apiKey:'fixture',fetchImpl:async(url,options)=>{
    assert.equal(url,'https://api.typesafe.ai/v1/systemone');
    assert.equal(options.headers.Authorization,'Bearer fixture');
    const body=JSON.parse(options.body);
    assert.equal(body.model,'jev-latest');
    assert.equal(body.questions.relevance.type,'choice');
    assert.match(body.questions.topic.criteria.topic_01_01,/AI 工具/);
    assert.equal(body.state.title,task.title);
    assert.ok(!Object.hasOwn(body.state,'bvid'));
    assert.deepEqual(body.state.intro,['迁移测试和实际操作']);
    return answer('related',0.92);
  }});
  assert.equal(outcome.result.decision,'PASS_V2');
  assert.equal(outcome.result.subcategory,'01.01');
  assert.equal(outcome.reviewer,'jev-1.14.0');
});

test('keeps uncertain or contradictory decisions available for evidence review',async()=>{
  for(const [route,probability,topic,expected] of [
    ['unrelated',0.98,'no_match','SKIPPED'],
    ['unrelated',0.87,'no_match','NEEDS_MORE_EVIDENCE'],
    ['unrelated',0.98,'topic_01_01','NEEDS_MORE_EVIDENCE'],
    ['related',0.94,'no_match','NEEDS_MORE_EVIDENCE'],
  ]) {
    const options={apiKey:'fixture',fetchImpl:async()=>answer(route,probability,topic)};
    assert.equal((await classifyJevPreview(task,snapshot,options)).result.decision,expected);
  }
});

test('rate limits leave pending work intact and resuming does not re-send saved items',async()=>{
  const pending=[task,{...task,task_id:'second'}];
  const committed=[];
  const engine={classification:()=>snapshot,agentPreview:()=>({tasks:[...pending]}),
    importAgentPreview(_run,[value]){committed.push(value);pending.shift();},status:()=>({})};
  let attempts=0;
  await assert.rejects(runJevPreview(engine,'test',{apiKey:'fixture',fetchImpl:async()=>{
    attempts++;
    return attempts===2?new Response('',{status:429}):answer('related',0.95);
  }}),/JEV_RATE_LIMIT/);
  assert.equal(committed.length,1);
  await runJevPreview(engine,'test',{apiKey:'fixture',fetchImpl:async()=>answer('related',0.95)});
  assert.deepEqual(committed.map(x=>x.task_id),['first','second']);
});

test('missing API credentials produce no request',async()=>{
  await assert.rejects(classifyJevPreview(task,snapshot,{apiKey:'',fetchImpl:async()=>{
    assert.fail('unexpected network call');
  }}),/TYPESAFE_API_KEY/);
});

test('pipeline saves Jev decisions in SQLite and resumes without repeating a request',async t=>{
  const root=mkdtempSync(join(tmpdir(),'scout-jev-'));
  const previousKey=process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY='fixture';
  t.after(()=>{
    if(previousKey===undefined)delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY=previousKey;
    rmSync(root,{recursive:true,force:true});
  });
  let requests=0;
  const options={agent:true,withMcp:async work=>work({call:async()=>({ok:false,code:'NO_SUBTITLE'})}),
    fetchImpl:async()=>{requests++;return answer('related',0.92);}};
  const open=()=>openPipeline(join(root,'evidence.sqlite'),join(root,'history.sqlite'),options);
  const engine=open();
  try {
    engine.seed('test',[{bvid:task.bvid,title:task.title,source:'home_feed'}]);
    await engine.screen('test');
    assert.equal((await engine.previewWithJev('test')).counts.FULL_EVIDENCE_PENDING,1);
    assert.equal(engine.evaluationPreview('test').candidates[0].first_decision,'PASS_V2');
  } finally {engine.close();}
  const reopened=open();
  try {
    assert.equal((await reopened.previewWithJev('test')).jev_processed,0);
    assert.equal(requests,1);
  } finally {reopened.close();}
});
