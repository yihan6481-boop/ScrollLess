import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { activeSubcategories } from './whole-video.mjs';

const classes = ['PASS_V2', 'SKIPPED', 'NEEDS_REVIEW'];
const columns = [...classes, 'EVIDENCE_PENDING', 'TECHNICAL_FAILURE', 'MISSING_PREDICTION'];
const read = file => JSON.parse(readFileSync(file, 'utf8'));

export function scoreHumanPreview(frozen, reviewed, predictions) {
  if (frozen.samples.length !== 100 || reviewed.manifest_id !== frozen.manifest_id ||
      reviewed.samples.length !== frozen.samples.length) throw new Error('HUMAN_MANIFEST_MISMATCH');
  const truth = new Map();
  const reviewedById = new Map(reviewed.samples.map(row => [row.sample_id, row]));
  for (const original of frozen.samples) {
    const row = reviewedById.get(original.sample_id);
    if (!row || row.bvid !== original.bvid || row.page !== original.page) throw new Error('HUMAN_MANIFEST_MISMATCH');
    if (row.label_source !== 'HUMAN_BLIND' || !classes.includes(row.decision) ||
        typeof row.reviewer_id !== 'string' || !row.reviewer_id.trim() ||
        !Number.isFinite(Date.parse(row.reviewed_at)) || typeof row.basis !== 'string' || !row.basis.trim() ||
        (row.decision === 'PASS_V2' ? !activeSubcategories.has(row.subcategory) : row.subcategory !== null)) continue;
    truth.set(row.bvid, row);
  }
  if (truth.size < 100) return { status: 'HUMAN_GOLD_NOT_READY', verified_count: truth.size, required: 100 };
  const byId = new Map(predictions.map(row => [row.bvid, row]));
  if (byId.size !== predictions.length) throw new Error('DUPLICATE_PREVIEW_PREDICTION');
  const completed = [...truth.keys()].filter(bvid => columns.slice(0, -1).includes(byId.get(bvid)?.decision)).length;
  if (completed < truth.size) return { status: 'QWEN_PREDICTIONS_NOT_READY', completed, required: truth.size };
  const confusion = Object.fromEntries(classes.map(key => [key, Object.fromEntries(columns.map(col => [col, 0]))]));
  const falseNegatives = [];
  let exact = 0;
  for (const [bvid, human] of truth) {
    const qwen = byId.get(bvid);
    const label = columns.includes(qwen?.decision) ? qwen.decision : 'MISSING_PREDICTION';
    confusion[human.decision][label]++;
    if (human.decision === 'PASS_V2' && label === 'PASS_V2' && human.subcategory === qwen.subcategory) exact++;
    if (human.decision === 'PASS_V2' && label === 'SKIPPED') falseNegatives.push(bvid);
  }
  const relevant = confusion.PASS_V2;
  const denominator = Object.values(relevant).reduce((a, b) => a + b, 0);
  const fraction = (num, den) => den ? { numerator: num, denominator: den, value: num / den } : null;
  return {
    status: 'MEASURED', confusion, false_negatives: falseNegatives,
    immediate_recall: fraction(relevant.PASS_V2, denominator),
    recall_including_adjudication: fraction(relevant.PASS_V2 + relevant.NEEDS_REVIEW, denominator),
    exact_subcategory_on_joint_pass: fraction(exact, relevant.PASS_V2),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, input, second, third] = process.argv.slice(2);
  if (mode === 'score' && input && second && third) {
    console.log(JSON.stringify(scoreHumanPreview(read(input), read(second), read(third)), null, 2));
  } else {
    console.error('Usage: preview-evaluation-v04.mjs score MANIFEST_JSON LABELED_JSON PREDICTIONS_JSON');
    process.exitCode = 1;
  }
}
