import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Preserve category codes accepted by the historical event and review contracts.
const legacyCategoryCounts = [9, 6, 7, 12, 6, 6, 6, 6, 6, 7, 6, 7];
const categoryNumber = index => String(index + 1).padStart(2, '0');
export const activeSubcategories = new Set(legacyCategoryCounts.flatMap((count, group) =>
  Array.from({length: count}, (_, topic) => categoryNumber(group) + '.' + categoryNumber(topic))
));
const states = new Set(['PASS_V2', 'SKIP_OUT_OF_SCOPE', 'UNREADABLE']);
const evidenceSources = new Set(['subtitle', 'ai_subtitle', 'ocr', 'mixed']);
const scoreKeys = ['content_value', 'depth_concreteness', 'credibility', 'practical_gain', 'watchability'];

export function favoriteBonus(favorites, likes) {
  if (!Number.isSafeInteger(favorites) || favorites < 0 || !Number.isSafeInteger(likes) || likes <= 0) {
    return { favorite_like_ratio: null, bonus_score: 0, ratio_unavailable: true };
  }
  const f = BigInt(favorites);
  const l = BigInt(likes);
  const bonus = 2n * f >= 3n * l ? 1 : f >= l ? 0.8 : 5n * f >= 4n * l ? 0.5 : 0;
  return { favorite_like_ratio: favorites / likes, bonus_score: bonus, ratio_unavailable: false };
}

// History event contract. V0.4 desktop reviews use validateFullReview.
export function validateCandidate(row) {
  if (!/^BV[A-Za-z0-9]{10}$/.test(row.bvid) || !['home_feed', 'following_recent'].includes(row.source) || !states.has(row.decision)) {
    throw new Error('Invalid candidate identity, source or gate');
  }
  const pass = row.decision === 'PASS_V2';
  if (pass && (!activeSubcategories.has(row.primary_v2_subcategory) || !evidenceSources.has(row.intro_source) || !row.intro_evidence?.trim())) {
    throw new Error('PASS_V2 requires an active subcategory and concrete intro evidence');
  }
  if (!pass && (row.primary_v2_subcategory != null || row.review != null)) {
    throw new Error('Only PASS_V2 may carry a subcategory or full review');
  }
  if (!row.review) return null;
  const { scores, blocker, full_evidence, favorites, likes } = row.review;
  if (!Array.isArray(row.review.reasons) || row.review.reasons.length !== 5 ||
      !row.review.reasons.every(reason => typeof reason === 'string' && reason.trim()) ||
      !scoreKeys.every(key => [0, 1, 2].includes(scores?.[key]))) throw new Error('Invalid review score or rationale');
  const base_score = scoreKeys.reduce((sum, key) => sum + scores[key], 0);
  const eligible = base_score >= 8 && !blocker && typeof full_evidence === 'string' && Boolean(full_evidence.trim());
  if (!eligible) return { base_score, eligible, total_score: null };
  const bonus = favoriteBonus(favorites, likes);
  return { base_score, eligible, ...bonus, total_score: base_score + bonus.bonus_score };
}

export function evaluateRun(batches) {
  const seen = new Set();
  return batches.map(batch => {
    return batch.candidates.map(row => {
      if (seen.has(row.bvid)) throw new Error('Duplicate BV in run');
      seen.add(row.bvid);
      return { bvid: row.bvid, result: validateCandidate(row) };
    });
  });
}

export function nextBatch({ pendingReviews, reviewsAttempted, candidatesSeen, recommendations, stopped = false },
  { maxFullReviews = 24, maxFeedCandidates = 120, softTarget = 4, feedBatchSize = 24 } = {}) {
  if (stopped) return { count: 0, reason: 'UPSTREAM_STOP' };
  if (pendingReviews > 0) return { count: 0, reason: 'REVIEW_QUEUE_FIRST' };
  if (recommendations >= softTarget) return { count: 0, reason: 'SOFT_TARGET_MET' };
  if (reviewsAttempted >= maxFullReviews) return { count: 0, reason: 'REVIEW_BUDGET' };
  if (candidatesSeen >= maxFeedCandidates) return { count: 0, reason: 'FEED_BUDGET' };
  return { count: Math.min(feedBatchSize, maxFeedCandidates - candidatesSeen), reason: 'MORE_CANDIDATES' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const run = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    const decisions = evaluateRun(run.batches);
    const activeBatches = run.expansion_batch == null ? run.batches :
      run.batches.filter(batch => batch.id === run.expansion_batch);
    if (!activeBatches.length) throw new Error('Missing expansion batch');
    const candidates = activeBatches.flatMap(batch => batch.candidates);
    const reviewsAttempted = candidates.filter(row => row.full_attempt).length;
    const pendingReviews = candidates.filter(row => row.decision === 'PASS_V2' && !row.full_attempt).length;
    const recommendations = candidates.filter(row => validateCandidate(row)?.eligible).length;
    const expansion = nextBatch({ pendingReviews, reviewsAttempted, candidatesSeen: candidates.length, recommendations,
      stopped: Boolean(run.stopped) || activeBatches.some(batch => Boolean(batch.feed?.error)) }, run.budget);
    console.log(JSON.stringify({ decisions, expansion }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
