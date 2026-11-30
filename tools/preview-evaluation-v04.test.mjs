import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scoreHumanPreview } from './preview-evaluation-v04.mjs';

test('requires 100 traceable human labels and keeps technical outcomes out of semantic classes', () => {
  const manifest = { manifest_id: 'fixture', samples: Array.from({ length: 100 }, (_, i) => ({
    sample_id: String(i), bvid: 'BV' + String(1000000000 + i), page: 1,
  })) };
  const reviewed = { manifest_id: 'fixture', samples: manifest.samples.map((x, i) => ({
    ...x, reviewer_id: 'fixture-reviewer', label_source: 'HUMAN_BLIND', reviewed_at: '2026-11-15',
    basis: 'fixture', decision: i < 4 ? 'PASS_V2' : 'SKIPPED', subcategory: i < 4 ? '04.11' : null,
  })) };
  const notHuman = structuredClone(reviewed);
  notHuman.samples[0].label_source = 'GPT';
  assert.deepEqual(scoreHumanPreview(manifest, notHuman, []),
    { status: 'HUMAN_GOLD_NOT_READY', verified_count: 99, required: 100 });
  assert.deepEqual(scoreHumanPreview(manifest, reviewed, []),
    { status: 'QWEN_PREDICTIONS_NOT_READY', completed: 0, required: 100 });
  const predictions = reviewed.samples.map(({ bvid }, i) => ({
    bvid, decision: ['PASS_V2', 'NEEDS_REVIEW', 'SKIPPED', 'TECHNICAL_FAILURE'][i] ?? 'SKIPPED',
    subcategory: i === 0 ? '04.11' : null,
  }));
  const metrics = scoreHumanPreview(manifest, reviewed, predictions);
  assert.equal(metrics.immediate_recall.value, 0.25);
  assert.equal(metrics.recall_including_adjudication.value, 0.5);
  assert.equal(metrics.exact_subcategory_on_joint_pass.value, 1);
  assert.deepEqual(metrics.false_negatives, [reviewed.samples[2].bvid]);
  assert.equal(metrics.confusion.PASS_V2.TECHNICAL_FAILURE, 1);
});
