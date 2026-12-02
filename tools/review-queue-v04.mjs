import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { evidenceHash, openEvidenceCache } from './cache-v04.mjs';
import { heldFullEvidence, introAudioDisagrees } from './evidence-v04.mjs';
import { activeSubcategories, favoriteBonus } from './whole-video.mjs';

import { readLegacyTaxonomy } from './taxonomy-v05.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
export const rubric = read('../prompts/full-review-v04.md');
export const reviewSchema = JSON.parse(read('../schemas/review-v04.schema.json'));
export const fullReviewBatchSize = 5;
export const dimensions = ['content_value','depth_concreteness','credibility','practical_gain','watchability'];
const taxonomy = readLegacyTaxonomy();
const taxonomyHash = digest(taxonomy);
const activeTaxonomy = taxonomy.split(/^## 3\./m)[1].split(/^## 4\./m)[0];
const privatePath = fileURLToPath(new URL('../.video-scout/cache/transcripts/evidence-v04.sqlite', import.meta.url));
const decode = row => row && ({ ...row, input: JSON.parse(row.input), output: JSON.parse(row.output) });

export function verifiedFullPart(evidence, expected, bvid) {
  if (evidence?.scope !== 'full' || evidence.status !== 'EVIDENCE_READY' || evidence.truncated !== false ||
      evidence.bvid !== bvid || evidence.page !== expected.page || evidence.cid !== expected.cid ||
      evidence.duration !== expected.duration || !Number.isFinite(expected.duration) || expected.duration <= 0 ||
      evidenceHash(evidence) !== expected.hash || !Array.isArray(evidence.segments) || evidence.segments.length < 2) return false;
  let start = 0;
  for (const cue of evidence.segments) {
    if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.start < start || cue.end < cue.start ||
        cue.start >= expected.duration || cue.end > expected.duration ||
        typeof cue.text !== 'string' || !cue.text.trim()) return false;
    start = cue.start;
  }
  return true;
}

const letters = str => str.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const short = (value, max, min = 0) => typeof value === 'string' && value.trim().length >= min && value.length <= max;
const exact = (obj, fields) => obj && Object.keys(obj).length === fields.length && fields.every(k => Object.hasOwn(obj,k));

function citeEvidence(ref, materials) {
  const part = materials.find(item => item.page === ref?.page);
  const cues = part?.segments.filter(x => x.end > ref.start && x.start < ref.end);
  const quote = short(ref?.quote,80,3) ? letters(ref.quote) : '';
  if (!exact(ref,['page','start','end','quote']) || !Number.isFinite(ref.start) || !Number.isFinite(ref.end) ||
      ref.start < 0 || ref.end <= ref.start || ref.end - ref.start > 45 || !quote ||
      !cues?.length || ref.start < cues[0].start || ref.end > cues.at(-1).end ||
      !letters(cues.map(x=>x.text).join('')).includes(quote)) throw new Error('INVALID_REVIEW_EVIDENCE');
  return ref.page + ':' + cues[0].start;
}

export function validateFullReview(output, materials, { legacy = false, subcategories = activeSubcategories } = {}) {
  const fields = legacy ? reviewSchema.required.filter(key => key !== 'v2_subcategory') : reviewSchema.required;
  const unrelated = !legacy && output?.v2_subcategory === null;
  const validScores = unrelated ? output.scores === null && output.reasons === null && output.blocker === null :
    Array.isArray(output?.scores) && output.scores.length === 5 && output.scores.every(n => [0,1,2].includes(n)) &&
    Array.isArray(output.reasons) && output.reasons.length === 5 && output.reasons.every(s => short(s,160,1));
  if (!exact(output, fields) || (!legacy && !unrelated && !subcategories.has(output.v2_subcategory)) ||
      !validScores || !short(output.whole_video_value,200,1) ||
      !short(output.credibility_caveats,200) || !short(output.visual_limitations,200) ||
      !(output.blocker === null || short(output.blocker,160,1)) || !short(output.version_scope,80) ||
      !Array.isArray(output.claims) || output.claims.length > 5 || !output.claims.every(s => short(s,120,1)) ||
      !Array.isArray(output.verification_sources) || output.verification_sources.length > 5 ||
      !output.verification_sources.every(s => short(s,240,1)) ||
      JSON.stringify(output.covered_parts) !== JSON.stringify(materials.map(x => x.transcript_hash)) ||
      !Array.isArray(output.evidence) || output.evidence.length < 2 || output.evidence.length > 5) {
    throw new Error('INVALID_REVIEW_CONTRACT');
  }
  const cited = new Set(output.evidence.map(ref => citeEvidence(ref, materials)));
  if (cited.size < 2) throw new Error('DUPLICATE_REVIEW_EVIDENCE');
  return output;
}

export function reviewScore(result, stats) {
  const base = result.v2_subcategory === null ? null : result.scores.reduce((a,b) => a+b,0);
  const bonus = favoriteBonus(stats?.favorite, stats?.like);
  const eligible = base !== null && base >= 8 && result.blocker === null;
  return { base_score: base, ...bonus, eligible, total_score: eligible ? base + bonus.bonus_score : null };
}

export function openReviewQueue(path = privatePath) {
  const cache = openEvidenceCache(path);
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS full_review_tasks (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, bvid TEXT NOT NULL,
      state TEXT NOT NULL, input TEXT NOT NULL, output TEXT NOT NULL DEFAULT 'null', verification TEXT
    );
    CREATE TABLE IF NOT EXISTS full_review_part_progress (
      task_id TEXT NOT NULL REFERENCES full_review_tasks(id),
      page INTEGER NOT NULL, hash TEXT NOT NULL, note TEXT NOT NULL, refs TEXT NOT NULL,
      reviewer TEXT NOT NULL, completed_at INTEGER NOT NULL,
      PRIMARY KEY(task_id, page)
    );`);
  const get = id => decode(db.prepare('SELECT * FROM full_review_tasks WHERE id=?').get(id));
  const tx = action => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = action(); db.exec('COMMIT'); return result; }
    catch(error) { db.exec('ROLLBACK'); throw error; }
  };
  function heldPages(task) {
    return task.input.parts.filter(part => {
      if (cache.identityHold(part.hash)) return true;
      const intro = cache.find(JSON.stringify([task.bvid,part.page,part.cid,part.duration,'intro']),Date.now(),'asr');
      return intro && introAudioDisagrees(cache.read(part.hash),intro);
    });
  }
  function materialPart(task, part) {
    const evidence = cache.read(part.hash);
    if (heldFullEvidence(cache, evidence)) throw new Error('SUBTITLE_IDENTITY_HOLD');
    if (!verifiedFullPart(evidence,part,task.bvid)) throw new Error('FULL_EVIDENCE_UNAVAILABLE');
    return evidence;
  }
  function material(task) {
    return task.input.parts.map(part => materialPart(task, part));
  }
  function progress(task) {
    const saved = db.prepare('SELECT * FROM full_review_part_progress WHERE task_id=?').all(task.id);
    return task.input.parts.map(part => {
      const row = saved.find(x => x.page === part.page && x.hash === part.hash);
      return {...part, state: row ? 'COMPLETE' : 'PENDING',
        ...(row ? {note:row.note,evidence:JSON.parse(row.refs),reviewer:row.reviewer,completed_at:row.completed_at} : {})};
    });
  }
  function pendingTask(id) {
    const task = get(id);
    if (!task || task.state !== 'PENDING_GPT_REVIEW' || task.output) throw new Error('FULL_TASK_NOT_PENDING');
    return task;
  }
  function release(id) { db.prepare('DELETE FROM evidence_dependencies WHERE task_id=?').run(id); }
  function copyProgress(id, successor) {
    db.prepare(`INSERT INTO full_review_part_progress
      SELECT ?,p.page,p.hash,p.note,p.refs,p.reviewer,p.completed_at FROM full_review_part_progress p
      WHERE p.task_id=? AND EXISTS (SELECT 1 FROM json_each(?) j
        WHERE json_extract(j.value,'$.page')=p.page AND json_extract(j.value,'$.hash')=p.hash)
      ON CONFLICT DO NOTHING`).run(successor.id,id,JSON.stringify(successor.input.parts));
  }
  // Promote already-reviewed rows persisted under the previous eight-point rule.
  if (db.prepare("SELECT 1 FROM full_review_tasks WHERE state='PENDING_VERIFICATION' LIMIT 1").get()) {
    tx(() => {
      const pending = db.prepare("SELECT * FROM full_review_tasks WHERE state='PENDING_VERIFICATION'").all();
      const update = db.prepare('UPDATE full_review_tasks SET state=? WHERE id=?');
      for (const row of pending) {
        let eligible = false;
        try {
          const task = decode(row);
          const result = validateFullReview(task.output.result, material(task),
            {legacy:!Object.hasOwn(task.output.result,'v2_subcategory')});
          eligible = reviewScore(result, task.input.stats).eligible;
        } catch {
          // Keep the saved result and dependency when its proof needs attention.
        }
        update.run(eligible ? 'FULL_READ' : 'NEEDS_EVIDENCE', row.id);
        if (eligible) release(row.id);
      }
    });
  }
  function enqueue({runId, bvid, title, subcategory, pages, stats, classification}, originalInput) {
    const snapshot = originalInput?.classification ?? classification;
    const allowed = snapshot ? new Set(snapshot.codes) : activeSubcategories;
    if (!/^[\w-]{1,80}$/.test(runId) || !/^BV[A-Za-z0-9]{10}$/.test(bvid) ||
        !short(title,250,1) || !allowed.has(subcategory) || !pages?.length ||
        !pages.every((part,i) => part.page === i+1 && Number.isSafeInteger(part.cid))) throw new Error('INVALID_FULL_TASK');
    const parts = pages.map(({page,cid,duration,hash})=>({page,cid,duration,hash}));
    const input = originalInput ? {...originalInput,parts} : {
      title,subcategory,parts,stats:{favorite:stats?.favorite,like:stats?.like},taxonomyHash:snapshot?.hash ?? taxonomyHash,
      ...(snapshot ? {classification:snapshot} : {}),
      rubricHash:digest([rubric,reviewSchema]),backend:snapshot?'agent_handoff':'desktop_handoff',
    };
    const id = 'full-' + digest([runId,bvid,input.title,input.subcategory,input.parts,input.taxonomyHash,input.rubricHash]);
    const existing = get(id);
    if (existing) return existing;
    material({input,bvid});
    db.prepare("INSERT INTO full_review_tasks(id,run_id,bvid,state,input) VALUES (?,?,?,'PENDING_GPT_REVIEW',?)")
      .run(id,runId,bvid,JSON.stringify(input));
    for (const part of parts) db.prepare('INSERT INTO evidence_dependencies VALUES(?,?)').run(id,part.hash);
    return get(id);
  }
  return {
    enqueue(task) { return tx(() => enqueue(task)); },
    reopen(runId, id) {
      return tx(() => {
        const task = get(id);
        if (task?.run_id !== runId) throw new Error('UNKNOWN_FULL_TASK');
        const successorId = 'full-' + digest(['reopen',id]);
        if (task.state === 'SUPERSEDED' && get(successorId)) return get(successorId);
        if (task.state !== 'NEEDS_EVIDENCE' || !task.output?.result?.blocker)
          throw new Error('FULL_REVIEW_HAS_NO_BLOCKER');
        for (const part of task.input.parts) {
          if (!verifiedFullPart(cache.read(part.hash),part,task.bvid)) throw new Error('FULL_EVIDENCE_UNAVAILABLE');
        }
        const input = {...task.input,reopened_from:id};
        db.prepare("INSERT INTO full_review_tasks(id,run_id,bvid,state,input) VALUES (?,?,?,'PENDING_GPT_REVIEW',?)")
          .run(successorId,runId,task.bvid,JSON.stringify(input));
        for (const part of input.parts) db.prepare('INSERT INTO evidence_dependencies VALUES(?,?)').run(successorId,part.hash);
        const successor = get(successorId);
        copyProgress(id,successor);
        db.prepare("UPDATE full_review_tasks SET state='SUPERSEDED' WHERE id=?").run(id);
        release(id);
        return successor;
      });
    },
    replaceHeldParts(id, replacements) {
      return tx(() => {
        const task = pendingTask(id);
        const held = heldPages(task);
        if (!Array.isArray(replacements) || !held.length || held.length !== replacements.length ||
            !held.every(p => replacements.some(r => r.page === p.page && r.hash !== p.hash)))
          throw new Error('INVALID_IDENTITY_REPLACEMENT');
        const parts = task.input.parts.map(p => {
          const replacement = replacements.find(r => r.page === p.page);
          return replacement ? {...p,hash:replacement.hash} : p;
        });
        const successor = enqueue({...task.input,runId:task.run_id,bvid:task.bvid,pages:parts},task.input);
        db.prepare("UPDATE full_review_tasks SET state='SUPERSEDED' WHERE id=?").run(id);
        copyProgress(id,successor);
        return successor;
      });
    },
    heldPages,
    progress(id) {
      const task = get(id);
      if (!task) throw new Error('UNKNOWN_FULL_TASK');
      return progress(task);
    },
    readPart(id, page) {
      const task = pendingTask(id);
      if (heldPages(task).length) throw new Error('SUBTITLE_IDENTITY_HOLD');
      const part = progress(task).find(p => p.page === page);
      if (!part) throw new Error('UNKNOWN_REVIEW_PART');
      return part.state === 'COMPLETE' && !task.input.reopened_from ? {part} : {part,material:materialPart(task,part)};
    },
    completeParts(id, entries, reviewer) {
      if (!short(reviewer,80,1) || !Array.isArray(entries) || !entries.length ||
          new Set(entries.map(entry=>entry?.page)).size !== entries.length) throw new Error('INVALID_REVIEW_PARTS');
      return tx(() => {
        const task = pendingTask(id);
        if (heldPages(task).length) throw new Error('SUBTITLE_IDENTITY_HOLD');
        const parts = progress(task);
        for (const entry of entries) {
          const part = parts.find(p => p.page === entry?.page);
          if (!exact(entry,['page','hash','note','evidence']) || !part || part.hash !== entry.hash ||
              !short(entry.note,600,1) || !Array.isArray(entry.evidence) || !entry.evidence.length ||
              entry.evidence.length > 3) throw new Error('INVALID_REVIEW_PART');
          if (part.state === 'COMPLETE') {
            if (part.note !== entry.note || digest(part.evidence) !== digest(entry.evidence) || part.reviewer !== reviewer)
              throw new Error('REVIEW_PART_CONFLICT');
            continue;
          }
          const current = materialPart(task,part);
          const distinct = new Set(entry.evidence.map(ref => citeEvidence(ref,[current])));
          if (distinct.size !== entry.evidence.length) throw new Error('DUPLICATE_REVIEW_EVIDENCE');
          db.prepare('INSERT INTO full_review_part_progress VALUES (?,?,?,?,?,?,?)')
            .run(id,part.page,part.hash,entry.note,JSON.stringify(entry.evidence),reviewer,Date.now());
        }
        return progress(task);
      });
    },
    get, material,
    find(runId, bvid) {
      return decode(db.prepare('SELECT * FROM full_review_tasks WHERE run_id=? AND bvid=? ORDER BY rowid DESC LIMIT 1')
        .get(runId, bvid));
    },
    list(runId) { return db.prepare('SELECT * FROM full_review_tasks WHERE run_id=? ORDER BY rowid').all(runId).map(decode); },
    packet(id) {
      const task = get(id);
      if (!task) throw new Error('UNKNOWN_FULL_TASK');
      const {title,subcategory,parts,reopened_from} = task.input;
      return {task_id:id,bvid:task.bvid,title,subcategory,parts,rubric,dimensions,taxonomy:task.input.classification?.active ?? activeTaxonomy,schema:reviewSchema,
        ...(reopened_from ? {previous_review:{task_id:reopened_from,result:get(reopened_from).output.result}} : {})};
    },
    import(id, output, reviewer) {
      if (!short(reviewer,80,1)) throw new Error('REVIEWER_REQUIRED');
      return tx(() => {
        const task = get(id);
        if (!task) throw new Error('UNKNOWN_FULL_TASK');
        if (task.state === 'SUPERSEDED') throw new Error('FULL_TASK_NOT_PENDING');
        if (task.output) {
          if (digest(task.output.result) !== digest(output) || task.output.reviewer !== reviewer) throw new Error('REVIEW_RESULT_CONFLICT');
          return task;
        }
        if (task.state !== 'PENDING_GPT_REVIEW') throw new Error('FULL_TASK_NOT_PENDING');
        if (heldPages(task).length) throw new Error('SUBTITLE_IDENTITY_HOLD');
        if (task.input.parts.length > 1 && progress(task).some(p => p.state !== 'COMPLETE'))
          throw new Error('FULL_REVIEW_PARTS_INCOMPLETE');
        const snapshot = task.input.classification;
        validateFullReview(output,material(task),snapshot ? {subcategories:new Set(snapshot.codes)} : undefined);
        const score = reviewScore(output,task.input.stats);
        const state = output.blocker ? 'NEEDS_EVIDENCE' : score.eligible ? 'FULL_READ' : 'REJECTED';
        db.prepare('UPDATE full_review_tasks SET output=?,state=? WHERE id=?')
          .run(JSON.stringify({reviewer,result:output,score}),state,id);
        if (state !== 'NEEDS_EVIDENCE') release(id);
        return get(id);
      });
    },
    close() { db.close(); cache.close(); },
  };
}
