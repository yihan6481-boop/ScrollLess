import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measureEvaluation, summarizeCodexUsage } from './evaluation-v05.mjs';
import { discoverBatch } from './discovery-batch-v05.mjs';
import { taxonomySnapshot } from './taxonomy-v05.mjs';

test('records abstentions and unverifiable checks separately from misses',()=>{
  const decisions=['PASS_V2','SKIPPED','NEEDS_MORE_EVIDENCE','SKIPPED','PASS_V2'];
  const candidates=decisions.map((first_decision,index)=>({bvid:String(index),first_decision}));
  const expected=['PASS_V2','PASS_V2','PASS_V2','UNKNOWN','SKIPPED'];
  const labels=expected.map((value,index)=>({bvid:String(index),expected:value}));
  const result=measureEvaluation({run_id:'fixture',candidates},labels,{});
  assert.equal(result.accuracy,1/4);
  assert.equal(result.false_negative_rate,1/3);
  assert.equal(result.undecided,1);
  assert.equal(result.false_positive,1);
  assert.equal(result.unknown,1);
  assert.throws(()=>measureEvaluation({candidates},labels.slice(1),{}),/ONE_LABEL/);
});

test('accumulates actual Codex counts without adding cached input twice',()=>{
  const entry=usage=>JSON.stringify({type:'turn.completed',usage});
  const first=entry({input_tokens:100,output_tokens:20,cached_input_tokens:15});
  const second=entry({input_tokens:200,output_tokens:17});
  assert.deepEqual(summarizeCodexUsage(first+'\n'+second),
    {turns:2,input_tokens:300,cached_input_tokens:15,output_tokens:37});
  assert.throws(()=>summarizeCodexUsage('{"type":"turn.failed"}'),/UNAVAILABLE/);
});

test('keeps source attribution while filling a fixed unique-candidate target',async()=>{
  const candidate=(bvid,source)=>({bvid,source});
  const home='home_feed', following='following_recent';
  const rounds=[
    {home:{videos:[candidate('1',home)]},following:{videos:[candidate('1',following)]}},
    {home:{videos:[candidate('1',home),candidate('2',home),candidate('3',home)]},following:{videos:[]}},
  ];
  const {candidates,audit}=await discoverBatch(1,1,{target:2,discover:async()=>rounds.shift()});
  assert.deepEqual(candidates.map(row=>[row.bvid,row.sources]),[['1',[home,following]],['2',[home]]]);
  assert.equal(audit.rounds.length,2);
  assert.equal(audit.error,null);
});

test('custom taxonomy rejects duplicate and misgrouped codes',()=>{
  const blocks=(...rows)=>['## 3. Active','### 13｜摄影',...rows,'## 4. On demand'].join('\n');
  assert.throws(()=>taxonomySnapshot(blocks('| 13.01 甲 | 规则 |','| 13.01 乙 | 规则 |')),/13\.01 乙/);
  assert.throws(()=>taxonomySnapshot(blocks('| 90.01 甲 | 规则 |')),/90\.01/);
  assert.deepEqual(taxonomySnapshot(blocks('| 13.01 甲 | 规则 |')).codes,['13.01']);
});
