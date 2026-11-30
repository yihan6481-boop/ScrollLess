import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const defaultPath = fileURLToPath(new URL('../.video-scout/cache/transcripts/evidence-v04.sqlite', import.meta.url));
const defaultTtl = 14 * 24 * 60 * 60 * 1000;

export function evidenceHash(evidence) {
  const { bvid, cid, page, scope, source, language, duration, segments } = evidence;
  return createHash('sha256').update(JSON.stringify([bvid, cid, page, scope, source, language, duration, segments])).digest('hex');
}

export function openEvidenceCache(path = defaultPath, ttl = defaultTtl) {
  if (!Number.isSafeInteger(ttl) || ttl <= 0) throw new Error('INVALID_EVIDENCE_TTL');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS evidence_cache (
      hash TEXT PRIMARY KEY, cache_key TEXT NOT NULL, payload TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS evidence_cache_lookup ON evidence_cache(cache_key, expires_at);
    CREATE TABLE IF NOT EXISTS evidence_dependencies (
      task_id TEXT NOT NULL,
      hash TEXT NOT NULL REFERENCES evidence_cache(hash) ON DELETE RESTRICT,
      PRIMARY KEY(task_id, hash)
    );
    CREATE INDEX IF NOT EXISTS evidence_dependency_hash ON evidence_dependencies(hash);
    CREATE TABLE IF NOT EXISTS evidence_identity_holds (
      hash TEXT PRIMARY KEY REFERENCES evidence_cache(hash) ON DELETE CASCADE,
      reason TEXT NOT NULL
    );
  `);
  const decode = row => row ? JSON.parse(row.payload) : null;
  return {
    find(key, now = Date.now(), source = null) {
      return decode(db.prepare(`SELECT payload FROM evidence_cache
        WHERE cache_key=? AND expires_at>? AND NOT EXISTS
          (SELECT 1 FROM evidence_identity_holds WHERE hash=evidence_cache.hash)
          AND (? IS NULL OR json_extract(payload,'$.source')=?)
        ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(key, now, source, source));
    },
    read(hash) {
      return decode(db.prepare('SELECT payload FROM evidence_cache WHERE hash=?').get(hash));
    },
    identityHold(hash) {
      return db.prepare('SELECT reason FROM evidence_identity_holds WHERE hash=?').get(hash)?.reason ?? null;
    },
    holdIdentity(hash, reason) {
      if (typeof reason !== 'string' || !reason.trim() || reason.length > 400) throw new Error('INVALID_IDENTITY_HOLD');
      db.prepare('INSERT OR IGNORE INTO evidence_identity_holds VALUES (?,?)').run(hash, reason);
    },
    findAcquiredSince(bvid, page, scope, since) {
      return decode(db.prepare(`SELECT payload FROM evidence_cache WHERE created_at>=?
        AND json_extract(payload,'$.bvid')=? AND json_extract(payload,'$.page')=?
        AND json_extract(payload,'$.scope')=? ORDER BY created_at DESC LIMIT 1`).get(since,bvid,page,scope));
    },
    save(key, evidence, now = Date.now()) {
      const hash = evidenceHash(evidence);
      const record = { ...evidence, transcript_hash: hash };
      db.prepare(`INSERT INTO evidence_cache VALUES (?,?,?,?,?) ON CONFLICT(hash) DO UPDATE
        SET cache_key=excluded.cache_key, payload=excluded.payload, created_at=excluded.created_at, expires_at=excluded.expires_at`)
        .run(hash, key, JSON.stringify(record), now, now + ttl);
      return record;
    },
    pin(taskId, hash) {
      db.prepare('INSERT INTO evidence_dependencies VALUES (?,?) ON CONFLICT DO NOTHING').run(taskId, hash);
    },
    release(taskId) {
      db.prepare('DELETE FROM evidence_dependencies WHERE task_id=?').run(taskId);
    },
    cleanup(now = Date.now()) {
      const removed = db.prepare(`DELETE FROM evidence_cache WHERE expires_at<=? AND NOT EXISTS
        (SELECT 1 FROM evidence_dependencies WHERE evidence_dependencies.hash=evidence_cache.hash)`).run(now).changes;
      const protectedHashes = db.prepare(`SELECT DISTINCT hash FROM evidence_cache JOIN
        (SELECT hash AS dependent_hash FROM evidence_dependencies) ON hash=dependent_hash WHERE expires_at<=?`).all(now);
      return { removed, protected: protectedHashes.map(row => row.hash) };
    },
    close() {
      db.close();
    },
  };
}
