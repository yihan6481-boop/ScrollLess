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
const answer=(route,probability)=>new Response(JSON.stringify({
  model:'jev-1.14.0',answers:{
    classification:{type:'choice',choice:route,probabilities:{[route]:probability}},
  },
}));

test('uses TypeSafe Choice with the frozen taxonomy and sends only bounded preview evidence',async()=>{
  const outcome=await classifyJevPreview(task,snapshot,{apiKey:'fixture',fetchImpl:async(url,options)=>{
    assert.equal(url,'https://api.typesafe.ai/v1/systemone');
    assert.equal(options.headers.Authorization,'Bearer fixture');
    const body=JSON.parse(options.body);
    assert.equal(body.model,'jev-latest');
    assert.deepEqual(Object.keys(body.questions),['classification']);
    assert.match(body.questions.classification.criteria.topic_01_01,/AI 工具/);
    assert.equal(body.state.title,task.title);
    assert.ok(!Object.hasOwn(body.state,'bvid'));
    assert.deepEqual(body.state.intro,['迁移测试和实际操作']);
    return answer('topic_01_01',0.92);
  }});
  assert.equal(outcome.result.decision,'PASS_V2');
  assert.equal(outcome.result.subcategory,'01.01');
  assert.equal(outcome.reviewer,'jev-1.14.0');
});

test('maps one choice to a decision and keeps the selected probability for audit',async()=>{
  for(const [route,probability,expected] of [
    ['unrelated',0.87,'SKIPPED'],
    ['insufficient',0.94,'NEEDS_MORE_EVIDENCE'],
    ['topic_01_01',0.57,'PASS_V2'],
  ]) {
    const options={apiKey:'fixture',fetchImpl:async()=>answer(route,probability)};
    const outcome=await classifyJevPreview(task,snapshot,options);
    assert.equal(outcome.result.decision,expected);
    assert.deepEqual(outcome.audit,{choice:route,probability,has_intro:true});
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
    return attempts===2?new Response('',{status:429}):answer('topic_01_01',0.95);
  }}),/JEV_RATE_LIMIT/);
  assert.equal(committed.length,1);
  await runJevPreview(engine,'test',{apiKey:'fixture',fetchImpl:async()=>answer('topic_01_01',0.95)});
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
    fetchImpl:async()=>{requests++;return answer('topic_01_01',0.92);}};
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

test('resume rechecks old Jev decisions once and acquires missing intro evidence',async t=>{
  const root=mkdtempSync(join(tmpdir(),'scout-jev-recheck-'));
  const previousKey=process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY='fixture';
  t.after(()=>{
    if(previousKey===undefined)delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY=previousKey;
    rmSync(root,{recursive:true,force:true});
  });
  let metadataRequests=0;
  let requests=0;
  const options={agent:true,withMcp:async work=>work({call:async(name)=>{
    if(name==='get_video_metadata') {
      metadataRequests++;
      if(metadataRequests===2)return {ok:true,value:{bvid:task.bvid,pages:[{page:1,cid:1,duration:20}]}};
    }
    if(name==='get_video_transcript')return {ok:true,value:{bvid:task.bvid,page:1,cid:1,
      data_source:'ai_subtitle',language:'zh',transcript:'[00:00:00 --> 00:00:20] 复核时取得的片头'}};
    return {ok:false,code:'NO_SUBTITLE'};
  }}),fetchImpl:async(_url,options)=>{
    requests++;
    assert.deepEqual(JSON.parse(options.body).state.intro,['复核时取得的片头']);
    return requests===1?new Response('',{status:429}):answer('unrelated',0.83);
  }};
  const open=()=>openPipeline(join(root,'evidence.sqlite'),join(root,'history.sqlite'),options);
  const old=open();
  try {
    old.seed('test',[{bvid:task.bvid,title:task.title,source:'home_feed'}]);
    await old.screen('test');
    const [preview]=old.agentPreview('test').tasks;
    old.importAgentPreview('test',[{task_id:preview.task_id,decision:'NEEDS_MORE_EVIDENCE',
      subcategory:null,reason:'legacy'}],'jev-1.14.0');
  } finally {old.close();}
  const engine=open();
  try {
    await assert.rejects(engine.resume('test'),/JEV_RATE_LIMIT/);
    assert.equal(engine.status('test').summary.pending_preview_recheck,1);
    assert.equal((await engine.resume('test')).counts.SKIPPED,1);
    const [result]=engine.evaluationPreview('test').candidates;
    assert.equal(result.first_decision,'NEEDS_MORE_EVIDENCE');
    assert.equal(result.jev_recheck.decision,'SKIPPED');
    assert.equal(result.jev_recheck.audit.probability,0.83);
    await engine.resume('test');
    assert.equal(metadataRequests,2);
    assert.equal(requests,2);
  } finally {engine.close();}
});
test('uncertain AI subtitles are replaced with audio in automatic and targeted rechecks',async t=>{
  const root=mkdtempSync(join(tmpdir(),'scout-jev-subtitle-repair-'));
  const previousKey=process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY='fixture';
  t.after(()=>{
    if(previousKey===undefined)delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY=previousKey;
    rmSync(root,{recursive:true,force:true});
  });
  const calls=[];
  const sent=[];
  const metadata={bvid:task.bvid,pages:[{page:1,cid:1,duration:20}]};
  let audioAvailable=true;
  const engine=openPipeline(join(root,'evidence.sqlite'),join(root,'history.sqlite'),{
    withMcp:async work=>work({call:async()=>({ok:true,value:metadata})}),
    acquireEvidence:async(bvid,page,scope,{platformMismatch,cache})=>{
      calls.push({scope,forced:Boolean(platformMismatch)});
      if(platformMismatch&&!audioAvailable)
        return {status:'EVIDENCE_PENDING',error_code:'INTRO_ASR_UNAVAILABLE',media_error:'MEDIA_HTTP_302',segments:[]};
      return cache.save(JSON.stringify([bvid,page,1,20,scope]),{
        bvid,page,cid:1,duration:20,scope,status:'EVIDENCE_READY',truncated:false,
        language:'zh',source:platformMismatch?'asr':'ai_subtitle',error_code:null,
        covered_intervals:[[0,20]],gaps:[],
        segments:scope==='intro'?[{start:0,end:20,text:platformMismatch?'真实的 AI 工具实操':'错配的水蛭字幕'}]:
          [{start:0,end:10,text:'导入工作流'},{start:10,end:20,text:'检验实际输出'}],
      });
    },
    fetchImpl:async(_url,options)=>{
      const {intro}=JSON.parse(options.body).state;
      sent.push(intro);
      return answer('topic_01_01',0.91);
    },
  });
  try {
    engine.seed('repair',[{bvid:task.bvid,title:task.title,source:'home_feed'}]);
    await engine.screen('repair');
    const [intro]=engine.agentPreview('repair').tasks;
    engine.importAgentPreview('repair',[{task_id:intro.task_id,decision:'NEEDS_MORE_EVIDENCE',subcategory:null,reason:'original'}],'jev-fixture');
    audioAvailable=false;
    await engine.recheckJevPreview('repair');
    const [failed]=engine.evaluationPreview('repair').candidates;
    assert.equal(failed.jev_recheck.decision,'NEEDS_MORE_EVIDENCE');
    assert.equal(failed.preview_asr_failure.media_error,'MEDIA_HTTP_302');
    assert.deepEqual(sent,[]);
    assert.deepEqual(await engine.recheckJevPreview('repair').then(x=>x.jev_rechecked),0);
    audioAvailable=true;
    const repaired=await engine.repairPreviewEvidence('repair',task.bvid);
    assert.equal(repaired.decision,'PASS_V2');
    assert.deepEqual(sent,[['真实的 AI 工具实操']]);
    const [candidate]=engine.evaluationPreview('repair').candidates;
    assert.equal(candidate.first_decision,'NEEDS_MORE_EVIDENCE');
    assert.equal(candidate.invalid_intro.source,'ai_subtitle');
    assert.equal(candidate.preview_source,'asr');
    const key=JSON.stringify([task.bvid,1,1,20,'full']);
    engine.cache.save(key,{bvid:task.bvid,page:1,cid:1,duration:20,scope:'full',source:'ai_subtitle',
      language:'zh',status:'EVIDENCE_READY',truncated:false,
      segments:[{start:0,end:10,text:'错视频的第一条字幕'},{start:10,end:20,text:'错视频的第二条字幕'}]});
    const prepared=await engine.prepare('repair');
    assert.equal(prepared.counts.PENDING_GPT_REVIEW,1);
    assert.deepEqual(calls,[{scope:'intro',forced:false},{scope:'intro',forced:true},
      {scope:'intro',forced:true},{scope:'full',forced:true}]);
    const [review]=engine.full.list('repair');
    assert.equal(engine.full.material(review)[0].source,'asr');
  } finally {engine.close();}
});
