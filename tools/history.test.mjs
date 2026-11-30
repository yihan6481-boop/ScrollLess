import test from 'node:test';
import assert from 'node:assert/strict';
import {openHistory} from './history.mjs';

const id='BV1Wj3y68EUD';
const item={bvid:id,source:'home_feed',title:'sample',fetched_at:'2026-11-14T00:00:00Z',batch:1,rank:1};
const evidence={primary_v2_subcategory:'01.05',intro_source:'ai_subtitle',intro_evidence:'explains repo-specific conventions'};
test('persists queue, source merge and feedback revision without rewriting appearances',()=>{
  const h=openHistory(':memory:');
  try {
    h.start('r1');h.start('r2');
    h.discover('r1',[item,item,{...item,source:'following_recent'}]);
    assert.equal(h.run('r1').candidates[0].sources.home_feed.appearances,1);
    assert.equal(Object.keys(h.run('r1').candidates[0].sources).length,2);
    h.record({bvid:id,run_id:'r1',status:'PENDING_FULL',payload:evidence});
    h.discover('r2',[item]);
    assert.equal(h.queue().length,1);
    assert.equal(h.resume('r2',id).resumed_from,'r1');
    const event={bvid:id,run_id:'r1',type:'feedback',event_id:'a',status:'已看'};
    assert.equal(h.record(event).inserted,true);
    assert.equal(h.record(event).inserted,false);
    assert.equal(h.queue().length,0);
    h.record({...event,event_id:'b',status:'想看',replaces:'a'});
    assert.equal(h.lookup(id).user_status,'想看');
    assert.equal(h.remove(id,'b',true),1);
    assert.equal(h.lookup(id).user_status,null);
    assert.equal(h.remove(id,'b'),1);
    assert.equal(h.remove(id),1);
    assert.equal(h.lookup(id).video,null);
    assert.equal(h.run('r1').candidates.length,0);
  } finally { h.db.close(); }
});

test('V0.2 cannot mark a partly previewed run finished', () => {
  const h = openHistory(':memory:');
  try {
    h.start('coverage');
    h.discover('coverage', [item]);
    assert.throws(() => h.finish('coverage', {}), /Unprocessed previews/);
    assert.deepEqual(h.finish('coverage', { preview_stop_reason: 'NETWORK_TIMEOUT' }),
      { preview_status: 'PARTIAL', preview_outstanding: 1 });
    assert.equal(h.run('coverage').finished_at, null);
    h.record({ bvid:id, run_id:'coverage', status:'PENDING_FULL', payload:evidence });
    assert.deepEqual(h.finish('coverage', {}), { preview_status: 'COMPLETE', preview_outstanding: 0 });
    assert.ok(h.run('coverage').finished_at);
  } finally { h.db.close(); }
});
