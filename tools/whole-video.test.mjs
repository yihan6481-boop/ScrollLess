import test from 'node:test';
import assert from 'node:assert/strict';
import { activeSubcategories, evaluateRun, favoriteBonus, nextBatch, validateCandidate } from './whole-video.mjs';

const candidate = { bvid: 'BV1Wj3y68EUD', source: 'home_feed', decision: 'PASS_V2',
  primary_v2_subcategory: '01.05', intro_source: 'ai_subtitle', intro_evidence: 'Describes repository workflow.' };
const review = { scores: { content_value: 2, depth_concreteness: 2, credibility: 2, practical_gain: 1, watchability: 1 },
  reasons: ['example', 'steps', 'source', 'application', 'structure'], full_evidence: 'Verified whole-video captions',
  favorites: 79, likes: 100 };

test('favorite-like bonus uses exact inclusive thresholds', () => {
  for (const [favorites, expected] of [[790,0],[800,0.5],[999,0.5],[1000,0.8],[1499,0.8],[1500,1],[2000,1]]) {
    assert.equal(favoriteBonus(favorites, 1000).bonus_score, expected);
  }
  for (const args of [[1,0],[-1,2],[NaN,2],[null,2],[1,Infinity]]) {
    assert.deepEqual(favoriteBonus(...args), { favorite_like_ratio: null, bonus_score: 0, ratio_unavailable: true });
  }
});

test('eight points admit, seven points and verification blockers never admit', () => {
  assert.equal(validateCandidate({ ...candidate, review }).total_score, 8);
  assert.equal(validateCandidate({ ...candidate, source: 'following_recent', review }).total_score, 8);
  assert.equal(validateCandidate({ ...candidate, review: { ...review, blocker: 'VISUAL_VERIFICATION_PENDING' } }).eligible, false);
  const low = { ...review, scores: { ...review.scores, watchability: 0 }, favorites: 300 };
  assert.equal(validateCandidate({ ...candidate, review: low }).total_score, null);
  assert.equal(validateCandidate({ ...candidate, review: { ...review, full_evidence: '' } }).eligible, false);
});

test('requires exact active subcategory, actual evidence and exclusive gate states', () => {
  const active = ['01.05','02.04','03.02','04.09','05.02','06.06','07.01','08.05','09.05','10.05','11.02','12.02'];
  for (const code of active) {
    assert(activeSubcategories.has(code));
    assert.equal(validateCandidate({ ...candidate, primary_v2_subcategory: code }), null);
    assert.throws(() => validateCandidate({ ...candidate, primary_v2_subcategory: code, decision: 'SKIP_OUT_OF_SCOPE' }));
  }
  for (const partial of [{ decision: 'PASS_EXPLORE' }, { primary_v2_subcategory: '13.01' }, { intro_evidence: '' }, { intro_source: 'description' }]) {
    assert.throws(() => validateCandidate({ ...candidate, ...partial }));
  }
  assert.throws(() => evaluateRun([{ candidates: [candidate, candidate] }]), /Duplicate BV/);
  assert.throws(() => evaluateRun([{ candidates: [candidate] }, { candidates: [candidate] }]), /Duplicate BV/);
});

test('drains passed videos before expansion and respects both budgets', () => {
  const run = { pendingReviews: 0, reviewsAttempted: 15, candidatesSeen: 50, recommendations: 2 };
  assert.equal(nextBatch({ ...run, pendingReviews: 1 }).reason, 'REVIEW_QUEUE_FIRST');
  assert.equal(nextBatch({ ...run, reviewsAttempted: 24 }).reason, 'REVIEW_BUDGET');
  assert.equal(nextBatch({ ...run, recommendations: 4 }).reason, 'SOFT_TARGET_MET');
  assert.equal(nextBatch({ ...run, candidatesSeen: 120 }).reason, 'FEED_BUDGET');
  assert.equal(nextBatch({ ...run, stopped: true }).reason, 'UPSTREAM_STOP');
  assert.equal(nextBatch({ ...run, candidatesSeen: 117 }).count, 3);
});
