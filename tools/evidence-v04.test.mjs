import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openEvidenceCache } from './cache-v04.mjs';
import { getEvidence, introAudioDisagrees, normalizePlatformTranscript } from './evidence-v04.mjs';
import { withGpuLease } from './gpu-v04.mjs';

const part = { bvid: 'BV14jJR6UEtN', page: 1, cid: 123, duration: 100, scope: 'intro' };
const response = transcript => ({
  ok: true, value: { bvid: part.bvid, page: part.page, data_source: 'ai_subtitle', language: 'ai-zh', transcript },
});
const completeIntro = response('[00:00:00 --> 00:00:10] 示例一\n[00:00:10 --> 00:00:21] 示例二');

test('checks identity, clip boundaries, truncation and coverage', () => {
  const ready = normalizePlatformTranscript(part, completeIntro);
  assert.equal(ready.status, 'EVIDENCE_READY');
  assert.deepEqual(ready.covered_intervals, [[0, 20]]);
  assert.equal(ready.segments[1].end, 20);
  assert.equal(normalizePlatformTranscript({ ...part, page: 2 }, completeIntro).error_code, 'SUBTITLE_IDENTITY_MISMATCH');
  assert.equal(normalizePlatformTranscript({ ...part, scope: 'full' }, completeIntro).status, 'EVIDENCE_READY');
  const truncated = { ok: true, value: { ...completeIntro.value, truncated: true } };
  assert.equal(normalizePlatformTranscript(part, truncated).error_code, 'SUBTITLE_TRUNCATED');
  const sparse = response('[00:00:08 --> 00:00:10] 前段\n[00:00:18 --> 00:00:19] 后段');
  assert.equal(normalizePlatformTranscript(part, sparse).status, 'EVIDENCE_READY');
  assert.deepEqual(normalizePlatformTranscript(part, sparse).gaps, [[0, 8], [10, 18]]);
  assert.deepEqual(normalizePlatformTranscript(part, response('')).segments, []);
  assert.equal(normalizePlatformTranscript(part, response('')).status, 'EVIDENCE_READY');
  assert.equal(normalizePlatformTranscript(part, response('[00:00:18 --> 00:00:12] 反向')).error_code, 'EVIDENCE_INVALID_TIMESTAMPS');
  assert.equal(normalizePlatformTranscript(part, response('[00:00:18 --> 00:02:00] 超长')).error_code, 'EVIDENCE_INVALID_TIMESTAMPS');
  assert.equal(normalizePlatformTranscript(part, {ok:false, code:'ACCESS_DENIED'}).error_code, 'ACCESS_DENIED');

  const full = {...part, scope: 'full'};
  const repaired = normalizePlatformTranscript(full,
    response('[00:00:19 --> 00:00:22] 示例一\n[00:01:38 --> 00:01:40.5] 示例二'));
  assert.equal(repaired.status, 'EVIDENCE_READY');
  assert.equal(repaired.segments[1].end, 100);
  assert.equal(repaired.timestamp_repairs[0].end_offset_seconds, 0.5);
  assert.equal(repaired.timestamp_repairs[0].repaired_end, 100);
  const shifted = normalizePlatformTranscript(full, response('[00:01:39 --> 00:01:44] 错位'));
  assert.equal(shifted.error_code, 'EVIDENCE_INVALID_TIMESTAMPS');
  assert.deepEqual(shifted.timestamp_issues[0], {
    cue: 1, start: 99, end: 104, duration: 100, end_offset_seconds: 4, excerpt: '错位',
  });
  assert.equal(normalizePlatformTranscript(full, {ok:true,value:{...completeIntro.value,cid:999}}).error_code,
    'SUBTITLE_IDENTITY_MISMATCH');
  assert.equal(normalizePlatformTranscript(full, response('')).error_code, 'EVIDENCE_EMPTY');
  assert.equal(normalizePlatformTranscript(full,{ok:true,value:{...completeIntro.value,truncated:true}}).error_code,
    'SUBTITLE_TRUNCATED');
});

test('can reuse cached evidence while retaining exactly the tasks that depend on it', async () => {
  const cache = openEvidenceCache(':memory:');
  try {
    let reads = 0;
    const mcp = {
      async call(name) {
        if (name === 'get_video_metadata') return { ok: true, value: { bvid: part.bvid, pages: [part] } };
        reads++;
        return completeIntro;
      },
    };
    const first = await getEvidence(part.bvid, 1, 'intro', { mcp, cache });
    const next = await getEvidence(part.bvid, 1, 'intro', { mcp, cache });
    assert.equal(reads, 1);
    assert.equal(next.cache_hit, true);
    assert.equal(next.transcript_hash, first.transcript_hash);
    const mismatch = await getEvidence(part.bvid, 1, 'intro', { mcp, cache, platformMismatch: true, introAsr: false });
    assert.equal(mismatch.error_code, 'SUBTITLE_SEMANTIC_MISMATCH');
    assert.equal(mismatch.transcript_hash, null);
    cache.pin('gpt-preview-pending', first.transcript_hash);
    cache.pin('ab-pending', first.transcript_hash);
    cache.release('gpt-preview-pending');
    assert.deepEqual(cache.cleanup(Number.MAX_SAFE_INTEGER), { removed: 0, protected: [first.transcript_hash] });
    cache.release('ab-pending');
    assert.deepEqual(cache.cleanup(Number.MAX_SAFE_INTEGER), { removed: 1, protected: [] });
    assert.equal(cache.read(first.transcript_hash), null);
  } finally {
    cache.close();
  }
});

test('only sufficiently aligned independent same-language speech can raise a subtitle hold', () => {
  const segments = lines => lines.map((text,index)=>({start:index*4,end:(index+1)*4,text}));
  const local = segments([
    'The workstation benchmarks three processors using the same memory configuration',
    'Run each test three times and leave the operating system settings unchanged',
    'The graph reports frame time averages and the lowest percentile result',
  ]);
  const unrelated = segments([
    'She packed picnic food for the beach and brought fruit along to the ocean',
    'Friends returned after swimming and shared sandwiches beside the umbrellas',
    'Before the rain arrived everyone walked back uphill towards the park',
  ]);
  const audio={...part,source:'asr',language:'en',status:'EVIDENCE_READY',segments:local};
  const platform={...part,scope:'full',source:'ai_subtitle',language:'ai-en',segments:unrelated};
  assert.equal(introAudioDisagrees(platform,audio),true);
  assert.equal(introAudioDisagrees({...platform,segments:local},audio),false);
  assert.equal(introAudioDisagrees({...platform,language:'ai-zh'},audio),false);
  assert.equal(introAudioDisagrees(platform,{...audio,source:'ai_subtitle'}),false);
  assert.equal(introAudioDisagrees({...platform,segments:unrelated.map(c=>({...c,start:c.start+40,end:c.end+40}))},audio),false);
});

test('serializes cooperative GPU callers and releases the lease after a failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'video-scout-lease-'));
  const path = join(dir, 'gpu.sqlite');
  try {
    await assert.rejects(withGpuLease(async () => {
      await assert.rejects(withGpuLease(() => assert.fail('Second GPU job ran'), path), { code: 'ERR_SQLITE_ERROR' });
      throw new Error('injected job error');
    }, path), /injected job error/);
    assert.equal(await withGpuLease(() => 'released', path), 'released');
  } finally {
    unlinkSync(path);
    rmdirSync(dir);
  }
});

test('a forbidden CDN response leaves the evidence pending without retrying the media', async context => {
  const fetchMedia = context.mock.method(globalThis, 'fetch', async url => {
    if (String(url).endsWith('/api/ps')) return Response.json({ models: [] });
    if (String(url).startsWith('https://api.bilibili.com/')) {
      return Response.json({ code: 0, data: { dash: { audio: [{
        mimeType: 'audio/mp4', codecs: 'mp4a', bandwidth: 200,
        baseUrl: 'https://test.bilivideo.com/audio', SegmentBase: { indexRange: '20-60' },
      }] } } });
    }
    return new Response(null, { status: 403 });
  });
  const mcp = {
    async call(name) {
      if (name === 'get_video_metadata') return { ok: true, value: { bvid: part.bvid, pages: [part] } };
      return { ok: false, code: 'SUBTITLE_UNAVAILABLE' };
    },
  };
  const result = await getEvidence(part.bvid, 1, 'intro', { mcp });
  assert.equal(result.status, 'EVIDENCE_PENDING');
  assert.equal(result.error_code, 'INTRO_ASR_UNAVAILABLE');
  assert.equal(result.media_error, 'MEDIA_RANGE_REFUSED_403');
  assert.equal(fetchMedia.mock.callCount(), 3);
  fetchMedia.mock.mockImplementation(async url => {
    assert.match(String(url), /\/api\/ps$/);
    return Response.json({ models: [{ name: 'busy' }] });
  });
  const busy = await getEvidence(part.bvid, 1, 'intro', { mcp });
  assert.equal(busy.media_error, 'GPU_BUSY_WITH_OLLAMA');
  assert.equal(fetchMedia.mock.callCount(), 4);
});
