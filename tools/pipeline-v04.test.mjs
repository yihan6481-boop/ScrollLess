import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openPipeline } from './pipeline-v04.mjs';
import { freezeExperiment, compareExperiment } from './ab-full-v04.mjs';
import { openReviewQueue, reviewScore, verifiedFullPart } from './review-queue-v04.mjs';

const bvid='BV1qVxi68EtY';
const cues=[{start:0,end:12,text:'布隆过滤器示例'},{start:12,end:24,text:'数据库仍须核验'}];
const meta={bvid,title:'布隆过滤器',source:'home_feed',subcategory:'04.03',stats:{favorite:15,like:10}};
function fixture(t, options) {
  const dir=mkdtempSync(join(tmpdir(),'scout-v04-'));
  const engine=openPipeline(join(dir,'cache.sqlite'),join(dir,'history.sqlite'),options);
  t.after(()=>{engine.close();for(const f of readdirSync(dir))unlinkSync(join(dir,f));rmdirSync(dir);});
  const evidence=engine.cache.save('full-1',{bvid,scope:'full',source:'ai_subtitle',language:'zh',cid:100,
    page:1,duration:24,truncated:false,status:'EVIDENCE_READY',segments:cues});
  const row={...meta,pages:[{page:1,cid:100,duration:24,hash:evidence.transcript_hash}]};
  const result={v2_subcategory:'04.03',scores:[2,2,1,1,2],reasons:['信息量','案例','有边界','可用于设计','结构清楚'],
    covered_parts:[evidence.transcript_hash],evidence:cues.map(c=>({page:1,start:c.start,end:c.end,quote:c.text})),
    whole_video_value:'理解概率过滤的边界',credibility_caveats:'',visual_limitations:'',blocker:null,
    claims:[],version_scope:'',verification_sources:[]};
  return {engine,row,evidence,result,dir};
}

test('accepts silence while rejecting truncated, mismatched or invalid full evidence',t=>{
  const {engine,row,evidence}=fixture(t);
  assert.ok(verifiedFullPart(evidence,row.pages[0],bvid));
  assert.equal(verifiedFullPart({...evidence,truncated:true},row.pages[0],bvid),false);
  assert.equal(verifiedFullPart(evidence,{...row.pages[0],page:2},bvid),false);
  const gapped=engine.cache.save('gap',{...evidence,duration:60});
  assert.equal(verifiedFullPart(gapped,{...row.pages[0],duration:60,hash:gapped.transcript_hash},bvid),true);
  const bad = engine.cache.save('bad', {...evidence,segments:[cues[0],{...cues[1],end:25}]});
  assert.equal(verifiedFullPart(bad,{...row.pages[0],hash:bad.transcript_hash},bvid),false);
  assert.throws(()=>engine.full.enqueue({...row,runId:'incomplete',pages:[...row.pages,{page:2,cid:101,duration:24,hash:'missing'}]}),
    /FULL_EVIDENCE_UNAVAILABLE/);
});

test('offline prepare, real quote validation, crash replay and the eight-point threshold',async t=>{
  const {engine,row,result,dir}=fixture(t);
  engine.seed('small',[row],true);
  await engine.prepare('small');
  const [task]=engine.full.list('small');
  assert.equal(task.state,'PENDING_GPT_REVIEW');
  const manifest=freezeExperiment(engine.full,'small',[task.id],join(dir,'manifest.json'),engine.cache,1);
  assert.equal(engine.cache.cleanup(Number.MAX_SAFE_INTEGER).protected.length,1);
  const fabricated=structuredClone(result);
  fabricated.evidence[0].quote='编造的证据';
  assert.throws(()=>engine.full.import(task.id,fabricated,'first'),/INVALID_REVIEW_EVIDENCE/);
  engine.full.import(task.id,result,'first');
  assert.equal(engine.full.import(task.id,result,'first').state,'FULL_READ');
  assert.equal(compareExperiment(manifest,engine.full,{})[0].evidenceStatus,'INCOMPLETE');
  assert.equal(engine.report('small').recommended[0].output.score.total_score,9);
  assert.equal(engine.seed('next',[row]).counts.HISTORY_EXCLUDED,1);
  const below=reviewScore({...result,scores:[2,2,1,1,1]},row.stats);
  assert.deepEqual([below.base_score,below.bonus_score,below.eligible],[7,1,false]);
  assert.equal(reviewScore({...result,blocker:'关键事实未核'},row.stats).eligible,false);
});

test('held evidence cannot enter a review and replacement preserves the original',async t=>{
  const {engine,row,evidence,result}=fixture(t);
  engine.seed('identity',[row],true);
  await engine.prepare('identity');
  const [task]=engine.full.list('identity');
  engine.cache.holdIdentity(evidence.transcript_hash,'Independent audio confirmed a different transcript.');
  assert.equal(engine.cache.find('full-1'),null);
  assert.deepEqual(engine.cache.read(evidence.transcript_hash),evidence);
  assert.equal(engine.status('identity').counts.SUBTITLE_IDENTITY_HOLD,1);
  assert.throws(()=>engine.full.material(task),/SUBTITLE_IDENTITY_HOLD/);
  assert.throws(()=>engine.full.import(task.id,result,'first'),/SUBTITLE_IDENTITY_HOLD/);

  const key=JSON.stringify([row.bvid,1,100,24,'full']);
  const trusted=engine.cache.save(key,{...evidence,source:'asr'});
  const repaired=await engine.repairReviewEvidence('identity',task.id);
  assert.equal(engine.full.get(task.id).state,'SUPERSEDED');
  assert.deepEqual(engine.full.get(task.id).input,task.input);
  assert.equal(engine.full.get(task.id).output,null);
  assert.equal(engine.full.material(engine.full.get(repaired.task_id))[0].transcript_hash,trusted.transcript_hash);
  assert.equal(engine.status('identity').counts.PENDING_GPT_REVIEW,1);
  assert.equal(engine.full.import(repaired.task_id,{...result,covered_parts:[trusted.transcript_hash]},'first').state,'FULL_READ');
});

test('multipart progress is validated, persistent and required for a final review',t=>{
  const {engine,row,evidence,result,dir}=fixture(t);
  const second=engine.cache.save('full-2',{...evidence,page:2,cid:101});
  const pages=[...row.pages,{page:2,cid:101,duration:24,hash:second.transcript_hash}];
  const task=engine.full.enqueue({...row,runId:'multipart',pages});
  const output={...result,covered_parts:pages.map(p=>p.hash)};
  const entry=page=>({page,hash:pages[page-1].hash,note:'阅读后记录关键内容',evidence:[{...result.evidence[0],page}]});
  assert.equal(engine.full.readPart(task.id,1).material.page,1);
  assert.throws(()=>engine.full.completeParts(task.id,[entry(1),{...entry(2),hash:'wrong'}],'first'),/INVALID_REVIEW_PART/);
  assert.equal(engine.full.progress(task.id)[0].state,'PENDING');
  engine.full.completeParts(task.id,[entry(1)],'first');
  const reopened=openReviewQueue(join(dir,'cache.sqlite'));
  try {
    assert.equal(reopened.readPart(task.id,1).part.state,'COMPLETE');
    assert.equal(reopened.readPart(task.id,1).material,undefined);
    assert.equal(reopened.readPart(task.id,2).material.page,2);
    assert.throws(()=>reopened.import(task.id,output,'first'),/FULL_REVIEW_PARTS_INCOMPLETE/);
    assert.throws(()=>reopened.completeParts(task.id,[{...entry(1),note:'改写原记录'}],'first'),/REVIEW_PART_CONFLICT/);
    reopened.completeParts(task.id,[entry(2)],'first');
    assert.equal(reopened.import(task.id,output,'first').state,'FULL_READ');
  } finally {reopened.close();}
});

test('promotes previously validated eight-point reviews without resubmission',async t=>{
  const {engine,row,result,dir}=fixture(t);
  engine.seed('legacy',[row],true);
  await engine.prepare('legacy');
  const [task]=engine.full.list('legacy');
  engine.full.import(task.id,result,'first');
  const path=join(dir,'cache.sqlite');
  const sqlite=new DatabaseSync(path);
  sqlite.prepare("UPDATE full_review_tasks SET state='PENDING_VERIFICATION' WHERE id=?").run(task.id);
  sqlite.close();
  engine.cache.pin(task.id,row.pages[0].hash);
  const reopened=openReviewQueue(path);
  try {
    assert.equal(reopened.get(task.id).state,'FULL_READ');
    assert.equal(reopened.get(task.id).output.reviewer,'first');
    assert.equal(engine.report('legacy').outcome,'COMPLETE');
    assert.equal(engine.report('legacy').recommended.length,1);
    assert.equal(engine.cache.cleanup(Number.MAX_SAFE_INTEGER).protected.length,0);
  } finally { reopened.close(); }
});

test('resumes at the failed full part and caps retries without resetting the budget on each invocation',async t=>{
  const calls=[];
  const pages=[{page:1,cid:101,duration:24},{page:2,cid:102,duration:24}];
  const withMcp=work=>work({async call(name,args) {
    calls.push([name,args.page??0]);
    if(name==='get_video_metadata')return {ok:true,value:{bvid,pages}};
    if(args.page===2)throw new Error('transient');
    return {ok:true,value:{bvid,page:1,cid:101,data_source:'ai_subtitle',language:'zh',
      transcript:'[00:00:00 --> 00:00:12] 第一段\n[00:00:12 --> 00:00:24] 第二段'}};
  }});
  const {engine,dir}=fixture(t,{withMcp});
  engine.seed('retry',[meta],true);
  assert.equal((await engine.prepare('retry')).candidates[0].evidence_failure.attempts,1);
  const reopened=openPipeline(join(dir,'cache.sqlite'),join(dir,'history.sqlite'),{withMcp});
  try {
    assert.equal((await reopened.prepare('retry')).candidates[0].evidence_failure.attempts,2);
    const report=await reopened.prepare('retry');
    assert.deepEqual(calls,[['get_video_metadata',0],['get_video_transcript',1],['get_video_transcript',2],['get_video_transcript',2]]);
    assert.equal(report.outcome,'PARTIAL');
    assert.equal(report.summary.needs_evidence,1);
    assert.equal(report.summary.filtered,0);
    assert.equal(report.summary.failed,0);
  } finally { reopened.close(); }
});

test('reconciles cached Qwen and GPT records and keeps evidence, GPT and failures in distinct counts',async t=>{
  const denied='BV1VmJo6KE9Q', repair='BV1LE4c6PE2A', ambiguous='BV1drnJ6BEQY';
  let calls=0;
  const withMcp=work=>work({async call() { calls++; return {ok:false,code:'ACCESS_DENIED'}; }});
  const {engine,row}=fixture(t,{withMcp});
  engine.seed('waiting',[row],true);
  engine.seed('waiting',[{...meta,bvid:repair},{...meta,bvid:ambiguous},{...meta,bvid:denied}]);
  for(const [id,bv] of [['repair',repair],['ambiguous',ambiguous],['denied',denied]]){
    const evidence=engine.cache.save(id,{bvid:bv,scope:'intro',source:'ai_subtitle',language:'zh',
      page:1,cid:123,duration:24,status:'EVIDENCE_READY',truncated:false,segments:[{start:0,end:20,text:'真实证据'}]});
    const preview={bvid:bv,run_id:'waiting',transcript_hash:evidence.transcript_hash};
    engine.preview.start(id,preview);
    engine.preview.finish(id,bv===repair?'QWEN_FAILED':'QWEN_VALID',
      {...preview,classification:bv===repair?undefined:{decision:'NEEDS_REVIEW'}},{adjudication:bv!==repair});
  }
  const [claimed]=engine.preview.claimAdjudication('batch','reviewer',['adjudication-denied']).tasks;
  engine.preview.completeAdjudication('batch','{}',[{id:claimed.task_id,state:'FULL_EVIDENCE_PENDING',
    data:{...claimed.payload,adjudication:{decision:'PASS_V2',subcategory:meta.subcategory}}}]);
  await engine.prepare('waiting');
  const initial=engine.status('waiting');
  assert.equal(initial.summary.pending_gpt_preview,1);
  assert.equal(initial.summary.pending_gpt_review,1);
  assert.equal(initial.summary.needs_evidence,1);
  assert.equal(initial.summary.failed,1);
  assert.equal(initial.summary.filtered,0);
  const resumed=await engine.prepare('waiting');
  assert.equal(resumed.candidates.find(item=>item.bvid===denied).state,'FULL_EVIDENCE_UNAVAILABLE');
  assert.equal(calls,1);
});

test('routes a GPT topic rejection before scoring and saves a confirmed correction', async t => {
  const {engine,row,result}=fixture(t);
  engine.seed('off-topic',[row],true);
  await engine.prepare('off-topic');
  const [unrelated]=engine.full.list('off-topic');
  const verdict={...result,v2_subcategory:null,scores:null,reasons:null,whole_video_value:'与主动收集主题无关'};
  assert.throws(()=>engine.full.import(unrelated.id,{...verdict,scores:result.scores},'reviewer'),/INVALID_REVIEW_CONTRACT/);
  assert.throws(()=>engine.full.import(unrelated.id,{...verdict,covered_parts:['bad']},'reviewer'),/INVALID_REVIEW_CONTRACT/);
  const rejected=engine.full.import(unrelated.id,verdict,'reviewer');
  assert.equal(rejected.state,'REJECTED');
  assert.equal(rejected.output.score.base_score,null);
  assert.equal(engine.report('off-topic').recommended.length,0);
  engine.seed('topic-correction',[row],true);
  await engine.prepare('topic-correction');
  const [related]=engine.full.list('topic-correction');
  assert.match(engine.full.packet(related.id).taxonomy,/04\.09/);
  engine.full.import(related.id,{...result,v2_subcategory:'04.09'},'reviewer');
  assert.equal(engine.report('topic-correction').recommended[0].data.subcategory,'04.09');
});

test('recovers only legacy topic and silence holds, and never treats a real acquisition error as skipped', async t => {
  const ids=['BV1VmJo6KE9Q','BV1LE4c6PE2A','BV1drnJ6BEQY','BV14jJR6UEtN'];
  const requests=[];
  const mcpCalls=[];
  const withMcp=work=>work({async call(name,args) {
    mcpCalls.push([name,args.bvid_or_url]);
    if(name==='get_video_metadata')return {ok:true,value:{bvid:args.bvid_or_url,pages:row.pages}};
    return {ok:false,code:'ACCESS_DENIED'};
  }});
  const fetchImpl=async (url,options)=>{
    const body=JSON.parse(options.body);
    const input=JSON.parse(body.messages[1].content);
    requests.push(input);
    const decision=input.bvid===ids[0]?'PASS_V2':'SKIPPED';
    return Response.json({done:true,done_reason:'stop',eval_count:40,prompt_eval_count:2000,message:{
      content:JSON.stringify({bvid:input.bvid,decision,subcategory:decision==='PASS_V2'?'04.03':null})}});
  };
  const {engine,row,dir}=fixture(t,{withMcp,fetchImpl});
  const run='recover-topics';
  engine.seed(run,[row],true);
  await engine.prepare(run);
  engine.seed(run,ids.map(bv=>({...meta,bvid:bv,author:'作者'})));
  const db=new DatabaseSync(join(dir,'cache.sqlite'));
  const update=db.prepare('UPDATE v04_candidates SET state=?,data=? WHERE run_id=? AND bvid=?');
  const set=(bv,state,fields)=>update.run(state,JSON.stringify({...meta,...fields}),run,bv);
  const intro=engine.cache.save('old',{bvid:ids[0],scope:'intro',source:'ai_subtitle',language:'zh',
    page:1,cid:123,duration:24,status:'EVIDENCE_READY',truncated:false,segments:[{start:8,end:12,text:'讲智能体'}]});
  const legacy={run_id:run,bvid:ids[0],transcript_hash:intro.transcript_hash,classification:{decision:'NEEDS_REVIEW'}};
  engine.preview.start('old',legacy);
  engine.preview.finish('old','QWEN_VALID',legacy,{adjudication:true});
  set(ids[0],'NEEDS_MORE_EVIDENCE',{intro_hash:intro.transcript_hash,preview_id:'old'});
  const failure=code=>({stage:'intro',page:1,code,attempts:1,retryable:false});
  set(ids[1],'INTRO_EVIDENCE_PENDING',{evidence_failure:failure('EVIDENCE_EMPTY')});
  set(ids[2],'INTRO_EVIDENCE_PENDING',{evidence_failure:failure('EVIDENCE_GAP')});
  set(ids[3],'INTRO_EVIDENCE_PENDING',{evidence_failure:failure('ACCESS_DENIED')});
  db.close();
  const status=await engine.screen(run,undefined,true);
  assert.equal(status.counts.FULL_EVIDENCE_PENDING,1);
  assert.equal(status.counts.SKIPPED,1);
  assert.equal(status.counts.INTRO_EVIDENCE_PENDING,2);
  assert.equal(status.counts.PENDING_GPT_REVIEW,1);
  assert.equal(status.summary.pending_gpt_preview,0);
  assert.deepEqual(requests.map(item=>[item.bvid,item.cues]),[[ids[0],['讲智能体']],[ids[1],[]]]);
  assert.deepEqual(mcpCalls,[['get_video_metadata',ids[2]],['get_video_transcript',ids[2]]]);
  assert.deepEqual((await engine.screen(run,undefined,true)).counts,status.counts);
  assert.equal(mcpCalls.length,2);
  assert.equal(requests.length,2);
});

test('rechecks only the old full evidence holds and leaves existing reviews untouched', async t => {
  const recovered = 'BV1VmJo6KE9Q', denied = 'BV1LE4c6PE2A';
  const part = {page:1,cid:123,duration:100};
  const calls = [];
  const withMcp = work => work({async call(name, args) {
    const bvid = args.bvid_or_url;
    calls.push([name,bvid]);
    return name === 'get_video_metadata' ? {ok:true,value:{bvid,pages:[part]}} :
      {ok:true,value:{bvid,page:1,cid:123,language:'zh',data_source:'subtitle',
        transcript:'[00:00:10 --> 00:00:12] 第一段\n[00:01:15 --> 00:01:20] 第二段'}};
  }});
  const {engine,dir,row,result} = fixture(t,{withMcp});
  const run = 'recheck';
  engine.seed(run,[row],true);
  await engine.prepare(run);
  const [review] = engine.full.list(run);
  const accepted = engine.full.import(review.id,result,'first');
  engine.seed(run,[{...meta,bvid:recovered},{...meta,bvid:denied}],true);
  const db = new DatabaseSync(join(dir,'cache.sqlite'));
  for (const [bvid,code] of [[recovered,'EVIDENCE_GAP'],[denied,'ACCESS_DENIED']]) {
    const data = {...meta,full_catalog:[part],error:code,
      evidence_failure:{stage:'full-page',page:1,code,attempts:1,retryable:false}};
    db.prepare("UPDATE v04_candidates SET state='FULL_EVIDENCE_UNAVAILABLE',data=? WHERE run_id=? AND bvid=?")
      .run(JSON.stringify(data),run,bvid);
  }
  db.close();
  const status = await engine.prepare(run,undefined,false,true);
  assert.equal(status.candidates.find(x=>x.bvid===recovered).state,'PENDING_GPT_REVIEW');
  assert.equal(status.candidates.find(x=>x.bvid===denied).error,'ACCESS_DENIED');
  assert.deepEqual(engine.full.get(review.id),accepted);
  await engine.prepare(run,undefined,false,true);
  assert.deepEqual(calls,[['get_video_metadata',recovered],['get_video_transcript',recovered]]);
});


test('a partial prior run excludes its seen BVs without inheriting its pending work', async t => {
  const {engine,dir,row,result} = fixture(t);
  const first = 'prior';
  const next = 'fresh';
  const ids = ['BV1VmJo6KE9Q','BV1LE4c6PE2A','BV1drnJ6BEQY','BV14jJR6UEtN'];
  const seen = [row,...ids.map(bvid=>({...meta,bvid}))];
  const fresh = {...meta,bvid:'BV1RR7d6FE1E'};
  engine.seed(first,[row],true);
  await engine.prepare(first);
  const [review] = engine.full.list(first);
  engine.full.import(review.id,result,'reviewer');
  engine.seed(first,seen.slice(1));
  const db = new DatabaseSync(join(dir,'cache.sqlite'));
  const states = ['REJECTED','SKIPPED','PENDING_GPT_REVIEW','FULL_EVIDENCE_UNAVAILABLE'];
  for (const [index,id] of ids.entries()) {
    db.prepare('UPDATE v04_candidates SET state=? WHERE run_id=? AND bvid=?').run(states[index],first,id);
  }
  db.close();
  assert.equal(engine.report(first).outcome,'PARTIAL');
  assert.equal(engine.status(next).total,0);
  assert.deepEqual(engine.full.list(next),[]);
  const newRun = engine.seed(next,[...seen,fresh]);
  assert.equal(newRun.counts.HISTORY_EXCLUDED,seen.length);
  assert.equal(newRun.candidates.find(x=>x.bvid===fresh.bvid).state,'DISCOVERED');
  assert.equal(newRun.summary.pending_gpt_review,0);
  assert.equal(newRun.summary.needs_evidence,0);
  assert.deepEqual(engine.full.list(next),[]);
  assert.equal(engine.status(first).summary.pending_gpt_review,1);
  assert.equal(engine.status(first).summary.needs_evidence,1);
});
