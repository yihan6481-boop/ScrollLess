import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openEvidenceCache } from './cache-v04.mjs';

const cachePath = fileURLToPath(new URL('../.video-scout/cache/transcripts/evidence-v04.sqlite', import.meta.url));
const decode = row => row && ({ ...row, payload: JSON.parse(row.payload) });

export function openQwenPreviewStore(path = cachePath) {
  openEvidenceCache(path).close();
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS preview_model_tasks (
      task_id TEXT PRIMARY KEY, phase TEXT NOT NULL, state TEXT NOT NULL,
      payload TEXT NOT NULL, error_fingerprint TEXT, finished_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS preview_model_calls (
      task_id TEXT NOT NULL REFERENCES preview_model_tasks(task_id),
      attempt INTEGER NOT NULL, telemetry TEXT,
      PRIMARY KEY(task_id, attempt)
    );
    CREATE TABLE IF NOT EXISTS preview_adjudication_batches (
      batch_id TEXT PRIMARY KEY, task_ids TEXT NOT NULL, reviewer TEXT NOT NULL,
      claimed_at TEXT NOT NULL, imported_at TEXT, output TEXT
    );
  `);
  const task = db.prepare('SELECT * FROM preview_model_tasks WHERE task_id=?');
  const hasEvidence = db.prepare('SELECT 1 FROM evidence_cache WHERE hash=?');
  const put = db.prepare('INSERT OR IGNORE INTO preview_model_tasks VALUES (?,?,?,?,NULL,NULL)');
  const pin = db.prepare('INSERT OR IGNORE INTO evidence_dependencies VALUES (?,?)');
  const unpin = db.prepare('DELETE FROM evidence_dependencies WHERE task_id=?');
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  return {
    getTask(id) { return decode(task.get(id)); },
    completedPreview(runId, bvid, promptVersion = null) {
      return decode(db.prepare(`SELECT * FROM preview_model_tasks
        WHERE phase='qwen_preview' AND finished_at IS NOT NULL AND state<>'QWEN_PAUSED' AND json_extract(payload,'$.run_id')=?
        AND json_extract(payload,'$.bvid')=? AND (? IS NULL OR json_extract(payload,'$.prompt_version')=?)
        ORDER BY rowid DESC LIMIT 1`).get(runId,bvid,promptVersion,promptVersion));
    },
    start(id, data) {
      return transaction(() => {
        const existing = decode(task.get(id));
        if (existing) return existing;
        if (data.transcript_hash !== null && !hasEvidence.get(data.transcript_hash)) return null;
        if (put.run(id, 'qwen_preview', 'QWEN_RUNNING', JSON.stringify(data)).changes) {
          if (data.transcript_hash) pin.run(id, data.transcript_hash);
        }
        return decode(task.get(id));
      });
    },
    beginCall(id, attempt) {
      db.prepare('INSERT INTO preview_model_calls(task_id,attempt) VALUES (?,?)').run(id, attempt);
    },
    endCall(id, attempt, telemetry) {
      db.prepare('UPDATE preview_model_calls SET telemetry=? WHERE task_id=? AND attempt=?')
        .run(JSON.stringify(telemetry), id, attempt);
    },
    calls(id) {
      return db.prepare('SELECT telemetry FROM preview_model_calls WHERE task_id=? ORDER BY attempt').all(id)
        .map(row => row.telemetry ? JSON.parse(row.telemetry) : { error_code: 'INTERRUPTED' });
    },
    finish(id, state, data, { fingerprint = null, adjudication = false, diagnostic, threshold } = {}) {
      return transaction(() => {
        if (adjudication) {
          const next = `adjudication-${id}`;
          put.run(next, 'gpt_preview_adjudication', 'PENDING_GPT_PREVIEW_ADJUDICATION', JSON.stringify(data));
          pin.run(next, data.transcript_hash);
          data = { ...data, adjudication_task_id: next };
        }
        if (fingerprint) {
          const previous = db.prepare(`SELECT error_fingerprint FROM preview_model_tasks
            WHERE phase='qwen_preview' AND finished_at IS NOT NULL ORDER BY finished_at DESC, rowid DESC LIMIT ?`)
            .all(threshold - 1);
          const circuit = previous.length === threshold - 1 && previous.every(row => row.error_fingerprint === fingerprint);
          if (diagnostic || circuit) {
            const next = `diagnosis-${fingerprint}`;
            const existing = decode(task.get(next));
            const count = (existing?.payload.occurrences ?? 0) + 1;
            const incident = { fingerprint, occurrences: count, circuit_open: circuit || existing?.payload.circuit_open === true,
              error_code: data.error_code, model_id: data.model_id, route_hash: data.route_hash, num_ctx: data.num_ctx,
              input_hash: data.input_hash, task_id: id, attempt_count: data.attempt_count };
            put.run(next, 'gpt_qwen_diagnosis', 'PENDING_GPT_DIAGNOSIS', JSON.stringify(incident));
            db.prepare('UPDATE preview_model_tasks SET payload=? WHERE task_id=?').run(JSON.stringify(incident), next);
            data = { ...data, diagnostic_task_id: next };
            state = 'QWEN_NEEDS_REPAIR';
          }
        }
        db.prepare(`UPDATE preview_model_tasks SET state=?, payload=?, error_fingerprint=?, finished_at=? WHERE task_id=?`)
          .run(state, JSON.stringify(data), fingerprint, Date.now(), id);
        if (!fingerprint) unpin.run(id);
        return { task_id: id, state, ...data };
      });
    },
    circuitOpen(modelId, routeHash) {
      return this.pending('gpt_qwen_diagnosis').find(row =>
        row.payload.model_id === modelId && row.payload.route_hash === routeHash && row.payload.circuit_open);
    },
    pending(phase) {
      return db.prepare('SELECT * FROM preview_model_tasks WHERE phase=? AND finished_at IS NULL ORDER BY rowid')
        .all(phase).map(decode);
    },
    screened(runId) {
      return db.prepare(`SELECT * FROM preview_model_tasks WHERE phase='qwen_preview' AND state='QWEN_VALID'
        AND json_extract(payload, '$.run_id')=? ORDER BY task_id`).all(runId).map(decode);
    },
    enqueueSkipAudit(selections) {
      return transaction(() => selections.map(({ previewId, audit }) => {
        const original = decode(task.get(previewId));
        if (original?.phase !== 'qwen_preview' || original.state !== 'QWEN_VALID' ||
            original.payload.classification?.decision !== 'SKIPPED') throw new Error('AUDIT_PREVIEW_NOT_SKIPPED');
        const id = `adjudication-${previewId}`;
        if (!task.get(id)) {
          const data = { ...original.payload, audit };
          if (!hasEvidence.get(data.transcript_hash)) throw new Error('AUDIT_EVIDENCE_EXPIRED');
          put.run(id, 'gpt_preview_adjudication', 'PENDING_GPT_PREVIEW_ADJUDICATION', JSON.stringify(data));
          pin.run(id, data.transcript_hash);
        }
        return id;
      }));
    },
    adjudicationBatch(batchId) {
      const row = db.prepare('SELECT * FROM preview_adjudication_batches WHERE batch_id=?').get(batchId);
      if (!row) return null;
      const tasks = JSON.parse(row.task_ids).map(id => decode(task.get(id)));
      return { ...row, tasks };
    },
    claimAdjudication(batchId, reviewer, ids) {
      return transaction(() => {
        const existing = this.adjudicationBatch(batchId);
        if (existing) {
          if (existing.reviewer !== reviewer || existing.task_ids !== JSON.stringify(ids)) {
            throw new Error('ADJUDICATION_CLAIM_CONFLICT');
          }
          return existing;
        }
        if (ids.some(id => {
          const row = task.get(id);
          return row?.phase !== 'gpt_preview_adjudication' || row.state !== 'PENDING_GPT_PREVIEW_ADJUDICATION';
        })) throw new Error('ADJUDICATION_TASK_UNAVAILABLE');
        db.prepare('INSERT INTO preview_adjudication_batches VALUES (?,?,?,?,NULL,NULL)')
          .run(batchId, JSON.stringify(ids), reviewer, new Date().toISOString());
        const mark = db.prepare("UPDATE preview_model_tasks SET state='PREVIEW_ADJUDICATING' WHERE task_id=?");
        for (const id of ids) mark.run(id);
        return this.adjudicationBatch(batchId);
      });
    },
    completeAdjudication(batchId, output, updates) {
      return transaction(() => {
        const batch = this.adjudicationBatch(batchId);
        if (!batch) throw new Error('ADJUDICATION_BATCH_UNKNOWN');
        if (batch.imported_at) {
          if (output !== batch.output) throw new Error('ADJUDICATION_RESULT_CONFLICT');
          return { reused: true };
        }
        if (updates.length !== batch.tasks.length || updates.some((row, i) =>
          row.id !== batch.tasks[i].task_id || batch.tasks[i].state !== 'PREVIEW_ADJUDICATING')) {
          throw new Error('ADJUDICATION_TASK_UNAVAILABLE');
        }
        const stamp = Date.now();
        const update = db.prepare('UPDATE preview_model_tasks SET state=?,payload=?,finished_at=? WHERE task_id=?');
        for (const { id, state, data } of updates) {
          update.run(state, JSON.stringify(data), stamp, id);
          unpin.run(id);
        }
        db.prepare('UPDATE preview_adjudication_batches SET imported_at=?,output=? WHERE batch_id=?')
          .run(new Date(stamp).toISOString(), output, batchId);
        return { reused: false };
      });
    },
    adjudicatedFullEvidence(runId) {
      return db.prepare(`SELECT * FROM preview_model_tasks
        WHERE phase='gpt_preview_adjudication' AND state='FULL_EVIDENCE_PENDING'
        AND json_extract(payload, '$.run_id')=? ORDER BY rowid`).all(runId).map(decode);
    },
    close() { db.close(); },
  };
}
