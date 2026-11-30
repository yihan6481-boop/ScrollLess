import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateCandidate } from './whole-video.mjs';

export const privateDb = fileURLToPath(new URL('../.video-scout/history.sqlite', import.meta.url));
const bv = /^BV[A-Za-z0-9]{10}$/;
const runKey = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const statuses = new Set(['DISCOVERED','PREVIEWED','PASS_V2','SKIPPED','UNREADABLE','PENDING_FULL','FULL_READ','NEEDS_EVIDENCE','RECOMMENDED','REJECTED','WATCHED']);
const feedback = new Set(['想看','已看','不感兴趣']);
const ratings = new Set(['值得','一般','不值']);
const now = () => new Date().toISOString();
const pack = x => JSON.stringify(x ?? {});
const unpack = x => JSON.parse(x);
function identity(id) {
  if (typeof id !== 'string' || !bv.test(id)) throw new Error('Invalid BVID');
}

export function openHistory(path = privateDb) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;');
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  tx(() => {
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > 1) throw new Error('Unsupported database schema');
    if (version === 1) return;
    db.exec(`
      CREATE TABLE videos(bvid TEXT PRIMARY KEY, meta TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL);
      CREATE TABLE runs(run_id TEXT PRIMARY KEY, version TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, budget TEXT NOT NULL, summary TEXT);
      CREATE TABLE run_candidates(
        run_id TEXT NOT NULL REFERENCES runs ON DELETE CASCADE, bvid TEXT NOT NULL REFERENCES videos ON DELETE CASCADE,
        sources TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(run_id,bvid));
      CREATE INDEX candidate_history ON run_candidates(bvid, updated_at);
      CREATE TABLE feedback_events(
        event_id TEXT PRIMARY KEY, bvid TEXT NOT NULL REFERENCES videos ON DELETE CASCADE,
        run_id TEXT REFERENCES runs ON DELETE SET NULL, status TEXT, rating TEXT, comment TEXT,
        recorded_at TEXT NOT NULL, withdrawn_at TEXT);
      CREATE INDEX feedback_video ON feedback_events(bvid);
      PRAGMA user_version=1;`);
  });

  function lookup(id, claims = [], versionScope = '', excludeRunId = '') {
    identity(id);
    const video = db.prepare('SELECT * FROM videos WHERE bvid=?').get(id);
    const events = db.prepare('SELECT * FROM feedback_events WHERE bvid=? AND withdrawn_at IS NULL ORDER BY rowid DESC').all(id);
    const rows = db.prepare('SELECT * FROM run_candidates WHERE bvid=? AND run_id<>? ORDER BY updated_at DESC, rowid DESC').all(id, excludeRunId)
      .map(({payload,sources,...rest}) => ({...rest, sources: unpack(sources), ...unpack(payload)}));
    const recommendations = rows.filter(row => row.status === 'RECOMMENDED');
    const recommended = recommendations.length > 0;
    const userStatus = events.find(event => event.status)?.status ?? (rows.some(row => row.status === 'WATCHED') ? '已看' : null);
    const claimMatches = [];
    if (Array.isArray(claims) && claims.length) {
      const wanted = new Set(claims.map(normalizeClaim));
      for (const row of db.prepare("SELECT bvid,payload FROM run_candidates WHERE status='RECOMMENDED' AND bvid<>? AND run_id<>?").all(id, excludeRunId)) {
        const data = unpack(row.payload);
        if ((data.version_scope ?? '') === versionScope && (data.claims ?? []).some(claim => wanted.has(normalizeClaim(claim)))) {
          if (!claimMatches.includes(row.bvid)) claimMatches.push(row.bvid);
        }
      }
    }
    return { video: video ? { ...video, meta: unpack(video.meta) } : null, recommended, user_status: userStatus,
      skip: (versionScope ? recommendations.some(row => (row.version_scope ?? '') === versionScope) : recommended)
        || userStatus === '已看' || userStatus === '不感兴趣',
      reusable: rows.find(row => row.status !== 'DISCOVERED') ?? null, claim_matches: claimMatches, feedback: events };
  }

  function start(runId, budget = {}, version = '0.2') {
    if (!runKey.test(runId ?? '')) throw new Error('Invalid run identifier');
    db.prepare('INSERT OR IGNORE INTO runs VALUES(?,?,?,NULL,?,NULL)').run(runId,version,now(),pack(budget));
  }
  function discover(runId, videos) {
    return tx(() => {
      const result = new Map();
      for (const video of videos) {
        identity(video.bvid);
        if (!['home_feed','following_recent'].includes(video.source)) throw new Error('Invalid discovery source');
        const time = now();
        const previous = db.prepare('SELECT meta FROM videos WHERE bvid=?').get(video.bvid);
        const old = previous ? unpack(previous.meta) : {};
        const meta = { bvid:video.bvid, title:video.title ?? old.title, author:video.author ?? old.author,
          duration_seconds:video.duration_seconds ?? old.duration_seconds,
          published_at:video.published_at ?? old.published_at ?? null, stats:video.stats ?? old.stats };
        db.prepare('INSERT INTO videos VALUES(?,?,?,?) ON CONFLICT(bvid) DO UPDATE SET meta=excluded.meta,last_seen=excluded.last_seen')
          .run(video.bvid,pack(meta),time,time);
        const row = db.prepare('SELECT sources FROM run_candidates WHERE run_id=? AND bvid=?').get(runId,video.bvid);
        const sources = row ? unpack(row.sources) : {};
        const prior = sources[video.source] ?? { appearances:0 };
        const same = prior.fetched_at === video.fetched_at && prior.batch === video.batch && prior.rank === video.rank;
        sources[video.source] = { appearances:prior.appearances+Number(!same), batch:video.batch, rank:video.rank, fetched_at:video.fetched_at };
        db.prepare("INSERT INTO run_candidates VALUES(?,?,?,'DISCOVERED','{}',?) ON CONFLICT(run_id,bvid) DO UPDATE SET sources=excluded.sources")
          .run(runId,video.bvid,pack(sources),time);
        result.set(video.bvid, lookup(video.bvid));
      }
      return [...result].map(([bvid,state])=>({bvid,...state}));
    });
  }
  function record(event) {
    return tx(() => {
      identity(event.bvid);
      if (event.type === 'feedback') {
        if (typeof event.event_id !== 'string' || !event.event_id || !feedback.has(event.status) ||
            (event.rating != null && !ratings.has(event.rating))) throw new Error('Invalid feedback event');
        const existing = db.prepare('SELECT * FROM feedback_events WHERE event_id=?').get(event.event_id);
        if (existing) {
          if (existing.bvid !== event.bvid || existing.status !== event.status || existing.rating !== (event.rating ?? null) ||
              existing.comment !== (event.comment ?? null)) throw new Error('Feedback ID conflicts with existing event');
          return { inserted:false };
        }
        if (event.replaces) {
          const changed = db.prepare('UPDATE feedback_events SET withdrawn_at=? WHERE event_id=? AND bvid=? AND withdrawn_at IS NULL')
            .run(now(),event.replaces,event.bvid).changes;
          if (!changed) throw new Error('Active feedback revision not found');
        }
        db.prepare('INSERT INTO feedback_events VALUES(?,?,?,?,?,?,?,NULL)')
          .run(event.event_id,event.bvid,event.run_id ?? null,event.status,event.rating ?? null,event.comment ?? null,now());
        return { inserted:true };
      }
      if (!statuses.has(event.status)) throw new Error('Invalid processing status');
      const row = db.prepare('SELECT * FROM run_candidates WHERE run_id=? AND bvid=?').get(event.run_id,event.bvid);
      if (!row) throw new Error('Candidate not discovered in run');
      if (['RECOMMENDED','WATCHED'].includes(row.status) && row.status !== event.status) {
        throw new Error('Cannot replace a terminal recommendation or watch record');
      }
      const payload = { ...unpack(row.payload), ...event.payload };
      if (event.status === 'PENDING_FULL' && Object.hasOwn(event.payload ?? {},'last_error') && payload.last_error) {
        payload.attempts = (payload.attempts ?? 0) + 1;
      }
      if (['PASS_V2','PENDING_FULL','FULL_READ','NEEDS_EVIDENCE','RECOMMENDED','REJECTED'].includes(event.status)) {
        const source = Object.keys(unpack(row.sources)).find(key => ['home_feed','following_recent'].includes(key));
        const result = validateCandidate({ bvid:event.bvid, source, decision:'PASS_V2',
          primary_v2_subcategory:payload.primary_v2_subcategory, intro_source:payload.intro_source,
          intro_evidence:payload.intro_evidence, review:payload.review });
        if (event.status === 'RECOMMENDED') {
          const state = lookup(event.bvid, payload.claims, payload.version_scope);
          if (!result?.eligible || ((state.skip || state.claim_matches.length) && row.status !== 'RECOMMENDED' && !payload.repeat_reason)) {
            throw new Error('Ineligible whole-video recommendation');
          }
          payload.result = result;
        }
      }
      db.prepare('UPDATE run_candidates SET status=?,payload=?,updated_at=? WHERE run_id=? AND bvid=?')
        .run(event.status,pack(payload),now(),event.run_id,event.bvid);
      return { status:event.status };
    });
  }
  function queue() {
    return db.prepare("SELECT c.bvid,MIN(c.updated_at) AS enqueued FROM run_candidates c JOIN runs r USING(run_id) WHERE r.version<>'0.3' AND c.status IN ('PASS_V2','PENDING_FULL') GROUP BY c.bvid ORDER BY enqueued,c.bvid").all()
      .map(({bvid})=>lookup(bvid)).filter(x=>!x.skip && ['PASS_V2','PENDING_FULL'].includes(x.reusable?.status)
        && (x.reusable.attempts ?? 0) < 3);
  }
  function finish(runId, summary) {
    return tx(() => {
      const row = db.prepare('SELECT version FROM runs WHERE run_id=?').get(runId);
      if (!row) throw new Error('Unknown run');
      const outstanding = db.prepare("SELECT COUNT(*) AS count FROM run_candidates WHERE run_id=? AND status IN ('DISCOVERED','PREVIEWED')").get(runId).count;
      const partial = ['0.2','0.3'].includes(row.version) && outstanding > 0;
      if (partial && (typeof summary?.preview_stop_reason !== 'string' || !summary.preview_stop_reason.trim())) {
        throw new Error('Unprocessed previews remain; continue the run or document its interruption');
      }
      const coverage = { preview_status: partial ? 'PARTIAL' : 'COMPLETE', preview_outstanding: outstanding };
      if (row.version === '0.3') {
        const full = db.prepare("SELECT COUNT(*) AS count FROM run_candidates WHERE run_id=? AND status IN ('PASS_V2','PENDING_FULL')").get(runId).count;
        if (full && (typeof summary?.full_stop_reason !== 'string' || !summary.full_stop_reason.trim())) {
          throw new Error('Unprocessed whole-video reviews remain; continue the same run or document its interruption');
        }
        coverage.full_outstanding = full;
        coverage.full_status = partial || full ? 'PARTIAL' : 'COMPLETE';
      }
      db.prepare('UPDATE runs SET finished_at=?,summary=? WHERE run_id=?')
        .run(partial || coverage.full_status === 'PARTIAL' ? null : now(),pack({...summary,...coverage}),runId);
      return coverage;
    });
  }
  function resume(runId, id) {
    return tx(() => {
      const state = lookup(id);
      const old = state.reusable;
      if (state.skip || !['PASS_V2','PENDING_FULL'].includes(old?.status) || (old.attempts ?? 0) >= 3) {
        throw new Error('No resumable review');
      }
      const {run_id, sources, status, updated_at, bvid, ...payload} = old;
      const result = db.prepare(`INSERT INTO run_candidates VALUES(?,?,?,'PENDING_FULL',?,?)
        ON CONFLICT(run_id,bvid) DO UPDATE SET status=excluded.status,payload=excluded.payload,updated_at=excluded.updated_at
        WHERE run_candidates.status='DISCOVERED'`)
        .run(runId,id,pack(sources),pack({...payload,resumed_from:run_id}),now());
      if (!result.changes) throw new Error('Review already recorded in this run');
      return { bvid:id, resumed_from:run_id };
    });
  }
  function run(runId) {
    const row = db.prepare('SELECT * FROM runs WHERE run_id=?').get(runId);
    if (!row) throw new Error('Unknown run');
    return { ...row, budget:unpack(row.budget), summary:row.summary ? unpack(row.summary) : null,
      candidates:db.prepare('SELECT c.*,v.meta FROM run_candidates c JOIN videos v USING(bvid) WHERE run_id=? ORDER BY c.rowid').all(runId)
        .map(({payload,meta,sources,...rest})=>({...rest,meta:unpack(meta),sources:unpack(sources),payload:unpack(payload)})) };
  }
  function remove(id, eventId, withdraw = false) {
    identity(id);
    return tx(() => {
      if (eventId && withdraw) return db.prepare('UPDATE feedback_events SET withdrawn_at=? WHERE bvid=? AND event_id=? AND withdrawn_at IS NULL').run(now(),id,eventId).changes;
      if (eventId) return db.prepare('DELETE FROM feedback_events WHERE bvid=? AND event_id=?').run(id,eventId).changes;
      return db.prepare('DELETE FROM videos WHERE bvid=?').run(id).changes;
    });
  }
  return {db,start,discover,lookup,record,queue,resume,finish,run,remove};
}

function normalizeClaim(s) {
  return String(s).normalize('NFKC').toLowerCase().trim().replace(/[\p{P}\s]+/gu,'');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const h = openHistory();
  try {
    const [action, arg, extra] = process.argv.slice(2);
    let result;
    switch (action) {
      case 'start': h.start(arg,extra ? unpack(readFileSync(extra,'utf8')) : {}); break;
      case 'discover': result = h.discover(arg,unpack(readFileSync(extra,'utf8'))); break;
      case 'record': result = unpack(readFileSync(arg,'utf8')).map(h.record); break;
      case 'lookup': {
        const query = extra ? unpack(readFileSync(extra,'utf8')) : {};
        result = h.lookup(arg,query.normalized_claims,query.version_scope);
        break;
      }
      case 'queue': result = h.queue(); break;
      case 'resume': result = h.resume(arg,extra); break;
      case 'run': result = h.run(arg); break;
      case 'finish': result = h.finish(arg,unpack(readFileSync(extra,'utf8'))); break;
      case 'withdraw': if(!extra) throw new Error('Event ID required'); result = h.remove(arg,extra,true); break;
      case 'delete-feedback': if(!extra) throw new Error('Event ID required'); result = h.remove(arg,extra); break;
      case 'delete-video': if(extra!=='--confirm') throw new Error('Explicit confirmation required'); result = h.remove(arg); break;
      case 'backup': if(!arg) throw new Error('Backup destination required'); h.db.prepare('VACUUM INTO ?').run(arg); break;
      default: throw new Error('Unknown history command');
    }
    console.log(pack(result));
  } catch(error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally { h.db.close(); }
}
