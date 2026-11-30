import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openPipeline } from './pipeline-v04.mjs';

const candidate = {bvid:'BV1qVxi68EtY',title:'示例',author:'作者',source:'home_feed'};

test('agent preview survives reopen and ties validation and deduplication to the run taxonomy', async t => {
  const dir = mkdtempSync(join(tmpdir(),'scout-agent-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  let taxonomy = '## 3. Active\n| 90.01 自定义 | 条件 |\n## 4. On demand';
  const open = () => openPipeline(join(dir,'evidence.db'),join(dir,'history.db'),{
    agent: true, readTaxonomy: () => taxonomy,
    withMcp: async fn => fn({call:async () => ({ok:false,code:'NO_EVIDENCE'})}),
  });
  let engine = open();
  try {
    engine.seed('first',[candidate]);
    await engine.screen('first');
    const packet = engine.agentPreview('first');
    const [task] = packet.tasks;
    assert.equal(task.author,'作者');
    assert.equal(task.subtitles.length,0);
    engine.close();
    engine = open();
    const oldTaxonomy = taxonomy;
    taxonomy = taxonomy.replace('90.01','90.02');
    assert.equal(engine.agentPreview('first').taxonomy_hash,packet.taxonomy_hash);
    const decision = {task_id:task.task_id,decision:'SKIPPED',subcategory:null,reason:'旧分类不相关'};
    assert.throws(() => engine.importAgentPreview('first',[{...decision,decision:'PASS_V2',subcategory:'90.02'}],'test'),/INVALID_AGENT_PREVIEW/);
    assert.equal(engine.importAgentPreview('first',[decision],'test').counts.SKIPPED,1);
    assert.equal(engine.importAgentPreview('first',[decision],'test').counts.SKIPPED,1);
    const newTaxonomy = taxonomy;
    taxonomy = oldTaxonomy;
    assert.equal(engine.seed('same',[candidate]).counts.HISTORY_EXCLUDED,1);
    taxonomy = newTaxonomy;
    assert.equal(engine.seed('next',[candidate]).counts.DISCOVERED,1);
  } finally { engine.close(); }
});


test('agent full review uses custom taxonomy and preserves feedback and favorite bonus', async t => {
  const dir=mkdtempSync(join(tmpdir(),'scout-agent-full-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const page={page:1,cid:100,duration:24};
  const cues='[00:00:00 --> 00:00:12] 夜景曝光实拍对照\n[00:00:12 --> 00:00:24] 长曝光要稳定支撑';
  const mcp={call:async (name)=>({ok:true,value:name==='get_video_metadata'
    ? {bvid:candidate.bvid,pages:[page]}
    : {bvid:candidate.bvid,page:1,language:'zh',data_source:'subtitle',transcript:cues}})};
  let markdown='## 3. Active\n| 13.01 夜景 | 实拍和相机参数 |\n## 4. Other';
  const engine=openPipeline(join(dir,'evidence.db'),join(dir,'history.db'),{
    agent:true,readTaxonomy:()=>markdown,withMcp:async fn=>fn(mcp),
  });
  try {
    const run='full';
    engine.seed(run,[{...candidate,stats:{favorite:15,like:10}}]);
    await engine.screen(run);
    const [task]=engine.agentPreview(run).tasks;
    assert.equal(task.subtitles.length,2);
    engine.importAgentPreview(run,[{task_id:task.task_id,decision:'PASS_V2',subcategory:'13.01',reason:'曝光对照'}],'test');
    markdown=markdown.replace('13.01','13.02');
    await engine.prepare(run);
    const [review]=engine.full.list(run);
    const material=engine.full.material(review);
    assert.match(engine.full.packet(review.id).taxonomy,/13\.01/);
    const output={v2_subcategory:'13.01',scores:[2,2,1,1,2],reasons:['收益','示例','边界','可迁移','结构清楚'],
      covered_parts:material.map(part=>part.transcript_hash),
      evidence:material[0].segments.map(cue=>({page:1,start:cue.start,end:cue.end,quote:cue.text})),
      whole_video_value:'观看曝光对照',credibility_caveats:'',visual_limitations:'',blocker:null,claims:[],
      version_scope:'',verification_sources:[]};
    assert.throws(()=>engine.full.import(review.id,{...output,v2_subcategory:'13.02'},'test'),/INVALID_REVIEW_CONTRACT/);
    engine.full.import(review.id,output,'test');
    const [recommended]=engine.report(run).recommended;
    assert.equal(recommended.output.score.total_score,9);
    assert.equal(engine.recordFeedback(run,candidate.bvid,'已看').inserted,true);
    assert.equal(engine.recordFeedback(run,candidate.bvid,'已看').inserted,false);
    assert.equal(engine.seed('next',[candidate]).counts.HISTORY_EXCLUDED,1);
  } finally {engine.close();}
});

test('legacy topic skips remain deduplicated until the user changes their taxonomy', t => {
  const dir=mkdtempSync(join(tmpdir(),'scout-agent-legacy-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cache=join(dir,'evidence.db'), history=join(dir,'history.db');
  const legacy=openPipeline(cache,history);
  legacy.seed('legacy',[candidate]);
  legacy.close();
  const db=new DatabaseSync(cache);
  db.prepare("UPDATE v04_candidates SET state='SKIPPED' WHERE run_id='legacy'").run();
  db.close();
  const current=openPipeline(cache,history,{agent:true});
  try {
    assert.equal(current.seed('default',[candidate]).counts.HISTORY_EXCLUDED,1);
  } finally { current.close(); }
  const edited=openPipeline(cache,history,{agent:true,
    readTaxonomy:()=> '## 3. Active\n| 90.01 自定义 | 示例 |\n## 4. On demand'});
  try {
    assert.equal(edited.seed('custom',[candidate]).counts.DISCOVERED,1);
  } finally { edited.close(); }
});
