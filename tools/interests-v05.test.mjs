import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPipeline } from './pipeline-v04.mjs';
import { readExampleTaxonomy, taxonomySnapshot } from './taxonomy-v05.mjs';
import { editInterests, listInterests } from './interests-v05.mjs';

test('creates one category per named interest and preserves explicit boundaries',()=>{
  const markdown=editInterests(readExampleTaxonomy(),'set',{
    topics:[{name:'AI 工具'},{name:'摄影',include:'实拍对照',exclude:'纯器材盘点'}],
    exclude:['AI 新闻'],
  });
  assert.deepEqual(taxonomySnapshot(markdown).codes,['01.01','02.01']);
  assert.deepEqual(listInterests(markdown),{
    topics:[{name:'AI 工具'},{name:'摄影',include:'实拍对照',exclude:'纯器材盘点'}],
    exclude:['AI 新闻'],
  });
  assert.match(markdown,/## 4\./);
});

test('patches named interests without changing other legacy sections or adding inferred topics',()=>{
  const old=readExampleTaxonomy();
  const prior=listInterests(old);
  const first=prior.topics[0].name;
  const second=prior.topics[1].name;
  const edited=editInterests(old,'update',{remove:[second],topics:[{name:first,exclude:'泛新闻'}]});
  const after=listInterests(edited);
  assert.equal(after.topics.length,prior.topics.length-1);
  assert.equal(after.topics[0].exclude,'泛新闻');
  const active=taxonomySnapshot(edited);
  assert.ok(active.codes.includes('01.01'));
  assert.ok(!active.codes.some(code=>code.startsWith('02.')));
  assert.match(active.active,/以实测、操作步骤/);
});

test('keeps IDs on a named patch and refuses ambiguous or empty changes',()=>{
  const old=editInterests(readExampleTaxonomy(),'set',{topics:[{name:'摄影'},{name:'做饭',include:'家常菜'}]});
  const edited=editInterests(old,'update',{remove:['摄影'],topics:[{name:'做饭',exclude:'探店'}]});
  assert.deepEqual(taxonomySnapshot(edited).codes,['02.01']);
  assert.deepEqual(listInterests(edited).topics,[{name:'做饭',include:'家常菜',exclude:'探店'}]);
  assert.throws(()=>editInterests(edited,'update',{remove:['探店']}),/找不到主题/);
  assert.throws(()=>editInterests(edited,'update',{remove:['做饭']}),/至少保留一个/);
});

test('run-only interests survive reopen and stay separate from the next regular run', t=>{
  const dir=mkdtempSync(join(tmpdir(),'video-scout-interests-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const profile=editInterests(readExampleTaxonomy(),'set',{topics:[{name:'AI 工具'}]});
  const once=editInterests(profile,'set',{topics:[{name:'摄影'}]});
  const open=()=>openPipeline(join(dir,'evidence.sqlite'),join(dir,'history.sqlite'),{
    agent:true,readTaxonomy:()=>profile,
  });
  const first=open();
  first.setRunTaxonomy('once',once);
  first.close();
  const second=open();
  try {
    const candidate={bvid:'BV1qVxi68EtY',title:'示例',source:'home_feed'};
    second.seed('once',[candidate]);
    assert.match(second.classification('once').active,/摄影/);
    assert.throws(()=>second.setRunTaxonomy('once',profile),/已固定兴趣/);
    second.seed('normal',[candidate]);
    assert.match(second.classification('normal').active,/AI 工具/);
    assert.doesNotMatch(second.classification('normal').active,/摄影/);
  } finally {second.close();}
});
