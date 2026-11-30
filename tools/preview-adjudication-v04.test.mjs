import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openEvidenceCache } from './cache-v04.mjs';
import { openQwenPreviewStore } from './qwen-preview-store-v04.mjs';
import { claimPreviewAdjudication, importPreviewAdjudication, sampleSkippedPreview } from './preview-adjudication-v04.mjs';

test('10+10 fixture can be claimed, resumed blind and imported atomically across two batches', t => {
  const dir = mkdtempSync(join(tmpdir(), 'scout-adjudication-'));
  const path = join(dir, 'preview.sqlite');
  const cache = openEvidenceCache(path);
  const store = openQwenPreviewStore(path);
  t.after(() => { store.close(); cache.close(); unlinkSync(path); rmdirSync(dir); });
  for (let n = 0; n < 20; n++) {
    const bvid = 'BV' + String(n + 1000000000);
    const evidence = cache.save(bvid, { bvid, page: 1, cid: n + 1, scope: 'intro', source: 'ai_subtitle',
      language: 'zh', duration: 70, status: 'EVIDENCE_READY', truncated: false, segments: [{ start: 0, end: 20, text: '证据' }] });
    const data = { run_id: 'fixture', bvid, page: 1, title: '片头', transcript_hash: evidence.transcript_hash };
    const id = 'qwen-' + n;
    store.start(id, data);
    store.finish(id, 'QWEN_VALID', { ...data, classification: { decision: n < 10 ? 'NEEDS_REVIEW' : 'SKIPPED', reason: 'old reason' } },
      { adjudication: n < 10 });
  }
  const sample = sampleSkippedPreview(store.screened('fixture'), { count: 10, seed: 'fixture' });
  assert.equal(sample.population, 10);
  const audited = store.enqueueSkipAudit(sample.selected);
  assert.deepEqual(store.enqueueSkipAudit(sample.selected), audited);
  const all = store.pending('gpt_preview_adjudication');
  assert.equal(all.length, 20);
  const ids = all.slice(0, 15).map(row => row.task_id);
  const claim = { batchId: 'one', reviewer: 'fixture', ids };
  const packet = claimPreviewAdjudication(store, cache, claim);
  assert.deepEqual(claimPreviewAdjudication(store, cache, claim), packet);
  assert.throws(() => claimPreviewAdjudication(store, cache, { ...claim, ids: ids.slice(1) }), /CLAIM_CONFLICT/);
  assert.doesNotMatch(JSON.stringify(packet.tasks), /old reason|classification|original_decision|transcript_hash/);
  assert.throws(() => claimPreviewAdjudication(store, cache, { ...claim, batchId: 'duplicate' }), /TASK_UNAVAILABLE/);
  const result = { batch_id: 'one', results: packet.tasks.map(row => ({
    task_id: row.task_id, decision: 'PASS_V2', subcategory: '04.11', evidence_interval: [0, 20], reason: '片头支持权限隔离',
  })) };
  assert.throws(() => importPreviewAdjudication(store, cache, { ...result, results: result.results.slice(1) }), /INCOMPLETE/);
  const invalid = structuredClone(result);
  invalid.results[0].evidence_interval = [0, 23];
  assert.throws(() => importPreviewAdjudication(store, cache, invalid), /INVALID_ADJUDICATION_INTERVAL/);
  assert.ok(store.adjudicationBatch('one').tasks.every(row => row.state === 'PREVIEW_ADJUDICATING'));
  const imported = importPreviewAdjudication(store, cache, result);
  assert.equal(imported.results.filter(row => row.false_negative).length, 5);
  assert.ok(imported.results.every(row => row.state === 'FULL_EVIDENCE_PENDING'));
  assert.equal(store.adjudicatedFullEvidence('fixture').length, 15);
  assert.equal(importPreviewAdjudication(store, cache, result).reused, true);
  assert.throws(() => importPreviewAdjudication(store, cache, { ...result, results: result.results.map(row =>
    ({ ...row, reason: 'different' })) }), /ADJUDICATION_RESULT_CONFLICT/);
  const second = claimPreviewAdjudication(store, cache, { ...claim, batchId: 'two', ids: all.slice(15).map(x => x.task_id) });
  assert.equal(second.tasks.length, 5);
  const final = importPreviewAdjudication(store, cache, { batch_id: 'two', results: second.tasks.map(({ task_id }) => ({
    task_id, decision: 'SKIPPED', subcategory: null, evidence_interval: [0, 20], reason: '离线测试确认跳过',
  })) });
  assert.ok(final.results.every(row => row.state === 'SKIPPED'));
  assert.equal(store.pending('gpt_preview_adjudication').length, 0);
  assert.equal(store.pending('gpt_qwen_diagnosis').length, 0);
});
