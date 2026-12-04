import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openPipeline } from './pipeline-v04.mjs';
import { openReviewQueue, reviewScore, verifiedFullPart } from './review-queue-v04.mjs';

const bvid='BV1qVxi68EtY';
const cues=[{start:0,end:12,text:'布隆过滤器示例'},{start:12,end:24,text:'数据库仍须核验'}];
const meta={bvid,title:'布隆过滤器',source:'home_feed',subcategory:'04.03',stats:{favorite:15,like:10}};
function fixture(t, options) {
  const dir=mkdtempSync(join(tmpdir(),'scout-v04-'));
  const engine=openPipeline(join(dir,'cache.sqlite'),join(dir,'history.sqlite'),{agent:false,...options});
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

async function commandFixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'scrollless-command-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const name of ['docs','prompts','schemas','tools']) {
    cpSync(new URL(`../${name}/`,import.meta.url),join(dir,name),{recursive:true});
  }
  const pipeline=await import(pathToFileURL(join(dir,'tools','pipeline-v04.mjs')).href);
  const command=(...args)=>JSON.parse(execFileSync(process.execPath,[join(dir,'tools','pipeline-v05.mjs'),...args],{encoding:'utf8'}));
  return {...pipeline,command,dir};
}

test('preview command keeps the database open through the Jev request and saves its decision',async t=>{
  const {main,openPipeline}=await commandFixture(t);
  const engine=openPipeline(undefined,undefined,{withMcp:async work=>work({call:async()=>({ok:false,code:'NO_SUBTITLE'})})});
  try {
    engine.seed('preview-command',[meta]);
    await engine.screen('preview-command');
  } finally {engine.close();}
  const previousKey=process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY='fixture';
  t.after(()=>{
    if(previousKey===undefined)delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY=previousKey;
  });
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({
    model:'jev-fixture',answers:{
      classification:{type:'choice',choice:'unrelated',probabilities:{unrelated:0.99}},
    },
  })));
  const result=await main(['preview','preview-command','1']);
  assert.equal(fetch.mock.callCount(),1);
  assert.equal(result.jev_processed,1);
  assert.equal((await main(['status','preview-command'])).counts.SKIPPED,1);
});

test('repair-review-evidence command keeps the database open while replacing held evidence',async t=>{
  const {main,openPipeline}=await commandFixture(t);
  const engine=openPipeline(undefined,undefined,{agent:false});
  let taskId;
  let replacement;
  try {
    const evidence=engine.cache.save('full-original',{bvid,scope:'full',source:'ai_subtitle',language:'zh',
      cid:100,page:1,duration:24,truncated:false,status:'EVIDENCE_READY',segments:cues});
    engine.seed('repair-command',[{...meta,pages:[{page:1,cid:100,duration:24,hash:evidence.transcript_hash}]}],true);
    await engine.prepare('repair-command');
    taskId=engine.full.list('repair-command')[0].id;
    engine.cache.holdIdentity(evidence.transcript_hash,'SUBTITLE_SEMANTIC_MISMATCH');
    replacement=engine.cache.save(JSON.stringify([bvid,1,100,24,'full']),{...evidence,source:'asr'});
  } finally {engine.close();}
  const repaired=await main(['repair-review-evidence','repair-command',taskId],{agent:false});
  assert.equal(repaired.replaced,taskId);
  assert.equal(repaired.parts[0].hash,replacement.transcript_hash);
  assert.equal((await main(['status','repair-command'],{agent:false})).counts.PENDING_GPT_REVIEW,1);
});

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

test('public recovery commands preserve a blocked multipart review and accept a verified resubmission',async t=>{
  const {openPipeline,command,dir}=await commandFixture(t);
  const run='recover-review';
  const engine=openPipeline();
  let task, blocked;
  try {
    const pages=[1,2].map(page=>{
      const evidence=engine.cache.save('review-'+page,{bvid,scope:'full',source:'asr',language:'zh',
        cid:100+page,page,duration:24,truncated:false,status:'EVIDENCE_READY',segments:cues});
      return {page,cid:100+page,duration:24,hash:evidence.transcript_hash};
    });
    engine.seed(run,[{...meta,pages}],true);
    await engine.prepare(run);
    [task]=engine.full.list(run);
    const evidence=cues.map(({start,end,text})=>({page:1,start,end,quote:text}));
    engine.full.completeParts(task.id,pages.map(({page,hash})=>({
      page,hash,note:'保留的分集笔记',evidence:[{...evidence[0],page}],
    })),'first');
    blocked={v2_subcategory:task.input.subcategory,scores:[2,2,1,1,2],reasons:['信息','示例','边界','价值','结构'],
      covered_parts:pages.map(part=>part.hash),evidence,whole_video_value:'测试总结',credibility_caveats:'',
      visual_limitations:'',blocker:'重要主张待核实',claims:['需要核实一项主张'],version_scope:'',verification_sources:[]};
    engine.full.import(task.id,blocked,'first');
    assert.throws(()=>engine.full.reopen('another-run',task.id),/UNKNOWN_FULL_TASK/);
  } finally {engine.close();}

  assert.equal(command('recheck-full-evidence',run).counts.NEEDS_EVIDENCE,1);
  const reopened=command('reopen-review',run,task.id);
  const id=reopened.task_id;
  assert.notEqual(id,task.id);
  assert.equal(reopened.state,'PENDING_GPT_REVIEW');
  assert.deepEqual(command('reopen-review',run,task.id),reopened);
  const {packet,progress}=command('read-review',run,id);
  assert.deepEqual(packet.previous_review,{task_id:task.id,result:blocked});
  assert.deepEqual(progress.map(part=>part.state),['COMPLETE','COMPLETE']);
  assert.equal(command('read-review-part',run,id,'2').material.page,2);
  assert.equal(command('review-batch',run).tasks[0].previous_review.result.blocker,blocked.blocker);
  const submit=join(dir,'review.json');
  const verified={...blocked,blocker:null,verification_sources:['https://example.com/primary']};
  writeFileSync(submit,JSON.stringify([{task_id:id,result:verified}]));
  assert.equal(command('import-review',run,submit,'second')[0].state,'FULL_READ');
  assert.equal(command('report',run).recommended,1);

  const saved=openPipeline();
  try {
    assert.deepEqual(saved.full.get(task.id).output.result,blocked);
    assert.throws(()=>saved.full.import(task.id,blocked,'first'),/FULL_TASK_NOT_PENDING/);
    assert.throws(()=>saved.full.reopen(run,id),/FULL_REVIEW_HAS_NO_BLOCKER/);
  } finally {saved.close();}
});

test('offline prepare, real quote validation, crash replay and the eight-point threshold',async t=>{
  const {engine,row,result,dir}=fixture(t);
  engine.seed('small',[row],true);
  await engine.prepare('small');
  const [task]=engine.full.list('small');
  assert.equal(task.state,'PENDING_GPT_REVIEW');
  assert.equal(engine.cache.cleanup(Number.MAX_SAFE_INTEGER).protected.length,1);
  const fabricated=structuredClone(result);
  fabricated.evidence[0].quote='编造的证据';
  assert.throws(()=>engine.full.import(task.id,fabricated,'first'),/INVALID_REVIEW_EVIDENCE/);
  engine.full.import(task.id,result,'first');
  assert.equal(engine.full.import(task.id,result,'first').state,'FULL_READ');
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
  } finally { reopened.close(); }
});

test('retries a new full metadata tool error on the next prepare and enqueues review', async t => {
  let metadataCalls = 0;
  const part = {page:1,cid:101,duration:24};
  const withMcp = work => work({async call(name) {
    if (name === 'get_video_metadata') {
      metadataCalls++;
      if (metadataCalls === 1) return {ok:false,code:'MCP_TOOL_ERROR'};
      return {ok:true,value:{bvid,pages:[part]}};
    }
    assert.equal(name,'get_video_transcript');
    return {ok:true,value:{bvid,page:1,cid:101,data_source:'subtitle',language:'zh',
      transcript:'[00:00:00 --> 00:00:12] 第一段\n[00:00:12 --> 00:00:24] 第二段'}};
  }});
  const {engine} = fixture(t,{withMcp});
  const run = 'metadata-recovery';
  engine.seed(run,[meta],true);
  const first = await engine.prepare(run);
  assert.equal(first.outcome,'PARTIAL');
  assert.equal(metadataCalls,1);
  const {stage,attempts,code,retryable} = first.candidates[0].evidence_failure;
  assert.deepEqual({stage,attempts,code,retryable},
    {stage:'full-metadata',attempts:1,code:'MCP_TOOL_ERROR',retryable:true});
  assert.equal((await engine.prepare(run)).counts.PENDING_GPT_REVIEW,1);
  assert.equal(engine.full.list(run).length,1);
  assert.equal(metadataCalls,2);
});

test('old metadata tool errors get one remaining attempt without reopening reviews or subtitle failures', async t => {
  const recovered = 'BV1VmJo6KE9Q', exhausted = 'BV1LE4c6PE2A', denied = 'BV1drnJ6BEQY';
  const subtitle = 'BV14jJR6UEtN', invalid = 'BV1RR7d6FE1E';
  const part = {page:1,cid:101,duration:24};
  const calls = [];
  const withMcp = work => work({async call(name,args) {
    const id = args.bvid_or_url;
    calls.push([name,id]);
    if (id === exhausted) return {ok:false,code:'MCP_TOOL_ERROR'};
    if (id === denied) return {ok:false,code:'ACCESS_DENIED'};
    if (id === invalid) return {ok:true,value:{bvid,pages:[part]}};
    assert.equal(id,recovered);
    if (name === 'get_video_metadata') return {ok:true,value:{bvid:id,pages:[part]}};
    return {ok:true,value:{bvid:id,page:1,cid:101,data_source:'subtitle',language:'zh',
      transcript:'[00:00:00 --> 00:00:12] 第一段\n[00:00:12 --> 00:00:24] 第二段'}};
  }});
  const {engine,dir,row,result} = fixture(t,{withMcp});
  const run = 'legacy-metadata-recovery';
  engine.seed(run,[row],true);
  await engine.prepare(run);
  const [review] = engine.full.list(run);
  const accepted = engine.full.import(review.id,result,'first');
  engine.seed(run,[recovered,exhausted,subtitle,denied,invalid].map(bvid=>({...meta,bvid})),true);

  const db = new DatabaseSync(join(dir,'cache.sqlite'));
  try {
    for (const id of [recovered,exhausted,subtitle]) {
      const stage = id === subtitle ? 'full-page' : 'full-metadata';
      const data = {...meta,bvid:id,error:'MCP_TOOL_ERROR',full_catalog:id === subtitle ? [part] : null,
        evidence_failure:{stage,page:id === subtitle ? 1 : undefined,attempts:1,code:'MCP_TOOL_ERROR',retryable:false}};
      db.prepare("UPDATE v04_candidates SET state='FULL_EVIDENCE_UNAVAILABLE',data=? WHERE run_id=? AND bvid=?")
        .run(JSON.stringify(data),run,id);
    }
  } finally { db.close(); }

  await engine.prepare(run);
  const status = await engine.prepare(run);
  const candidate = id => status.candidates.find(row=>row.bvid===id);
  assert.equal(status.outcome,'PARTIAL');
  assert.equal(candidate(recovered).state,'PENDING_GPT_REVIEW');
  assert.equal(candidate(exhausted).evidence_failure.attempts,2);
  assert.equal(candidate(exhausted).error,'MCP_TOOL_ERROR');
  assert.equal(candidate(denied).evidence_failure.retryable,false);
  assert.equal(candidate(denied).error,'ACCESS_DENIED');
  assert.equal(candidate(invalid).evidence_failure.retryable,false);
  assert.equal(candidate(invalid).error,'FULL_METADATA_UNAVAILABLE');
  assert.equal(candidate(subtitle).evidence_failure.attempts,1);
  assert.deepEqual(engine.full.get(review.id),accepted);
  assert.deepEqual(calls,[
    ['get_video_metadata',recovered],['get_video_transcript',recovered],
    ['get_video_metadata',exhausted],['get_video_metadata',denied],['get_video_metadata',invalid],
  ]);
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
  assert.match(engine.full.packet(related.id).taxonomy,/04\.01/);
  engine.full.import(related.id,{...result,v2_subcategory:'04.01'},'reviewer');
  assert.equal(engine.report('topic-correction').recommended[0].data.subcategory,'04.01');
});

test('rechecks only the old full evidence holds and leaves existing reviews untouched', async t => {
  const recovered = 'BV1VmJo6KE9Q', denied = 'BV1LE4c6PE2A';
  const part = {page:1,cid:123,duration:100};
  const calls = [];
  const interrupted = new AbortController();
  let interruptTranscript = true;
  const withMcp = work => work({async call(name, args) {
    const bvid = args.bvid_or_url;
    calls.push([name,bvid]);
    if (name === 'get_video_transcript' && interruptTranscript) {
      interrupted.abort();
      return {ok:false,code:'MCP_EVIDENCE_REQUEST_FAILED'};
    }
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
  const beforeRetry = await engine.prepare(run,interrupted.signal,true);
  assert.equal(beforeRetry.candidates.find(x=>x.bvid===recovered).error,'EVIDENCE_GAP');
  interruptTranscript = false;
  const status = await engine.prepare(run,undefined,true);
  assert.equal(status.candidates.find(x=>x.bvid===recovered).state,'PENDING_GPT_REVIEW');
  assert.equal(status.candidates.find(x=>x.bvid===denied).error,'ACCESS_DENIED');
  assert.deepEqual(engine.full.get(review.id),accepted);
  await engine.prepare(run,undefined,true);
  assert.deepEqual(calls,[
    ['get_video_metadata',recovered],['get_video_transcript',recovered],
    ['get_video_metadata',recovered],['get_video_transcript',recovered],
  ]);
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
