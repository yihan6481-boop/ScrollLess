import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openEvidenceCache } from './cache-v04.mjs';
import { discoverBatch } from './discovery-batch-v05.mjs';
import { packReviewBatch } from './agent-review-v05.mjs';
import { editInterests, listInterests, readInterestInput } from './interests-v05.mjs';
import { classifyJevPreview, jevIntroText, runJevPreview } from './jev-preview-v05.mjs';
import { getEvidence, heldFullEvidence } from './evidence-v04.mjs';
import { withBilibiliMcp } from './mcp-stdio-v04.mjs';
import { digest, fullReviewBatchSize, openReviewQueue, verifiedFullPart } from './review-queue-v04.mjs';
import { withGpuLease } from './gpu-v04.mjs';
import { openHistory, privateDb } from './history.mjs';
import { activeSubcategories } from './whole-video.mjs';
import { readTaxonomy as currentTaxonomy, readLegacyTaxonomy, legacyTaxonomyHashes, taxonomySnapshot } from './taxonomy-v05.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const cachePath = join(root,'.video-scout','cache','transcripts','evidence-v04.sqlite');
const read = x => JSON.parse(readFileSync(x,'utf8').replace(/^\uFEFF/,''));
const safe = x => String(x??'').replace(/[\r\n<>|]/g,' ').replace(/[[\]]/g,'');
const claimKey = x => x.normalize('NFKC').toLowerCase().replace(/\s/g,'');
const terminal = new Set(['SKIPPED','HISTORY_EXCLUDED','FULL_READ','REJECTED']);
const introWork = new Set(['DISCOVERED', 'INTRO_EVIDENCE_PENDING']);
const fullWork = new Set(['FULL_EVIDENCE_PENDING', 'FULL_EVIDENCE_UNAVAILABLE']);
const evidenceWait = new Set(['INTRO_EVIDENCE_PENDING','FULL_EVIDENCE_PENDING','FULL_EVIDENCE_UNAVAILABLE',
  'NEEDS_EVIDENCE','EVIDENCE_PENDING','NEEDS_MORE_EVIDENCE','SUBTITLE_IDENTITY_HOLD']);
const evidenceAttempts = 2;
const canRecheckJev = row => row.state==='NEEDS_MORE_EVIDENCE' && !row.data.jev_recheck && !row.data.preview_repair &&
  /^jev[-.\w]{0,70}$/.test(row.data.agent_decision?.reviewer ?? '');
const temporaryErrors = new Set(['INTERRUPTED','MCP_EVIDENCE_REQUEST_FAILED','BILIBILI_API_ERROR',
  'RESOURCE_LIMIT','MEDIA_TIMEOUT','GPU_LEASE_BUSY']);
const isFullMetadataToolError = (stage, code) => stage === 'full-metadata' && code === 'MCP_TOOL_ERROR';
const temporaryEvidence = (code, stage) => isFullMetadataToolError(stage, code) ||
  temporaryErrors.has(code) || /^(?:MEDIA_HTTP|MEDIA_RANGE_REFUSED|PLAYBACK_HTTP)_(?:429|5\d\d)$/.test(code);

export function openPipeline(path=cachePath,historyPath=privateDb,{withMcp=withBilibiliMcp,fetchImpl=globalThis.fetch,agent=true,readTaxonomy=currentTaxonomy,acquireEvidence=getEvidence}={}) {
  const cache=openEvidenceCache(path), full=openReviewQueue(path);
  const db=new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS v04_candidates(
    run_id TEXT,bvid TEXT,state TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(run_id,bvid));
    CREATE TABLE IF NOT EXISTS v04_runs(id TEXT PRIMARY KEY, source_audit TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS v05_taxonomies(run_id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS v04_recommendations(
      run_id TEXT,bvid TEXT,PRIMARY KEY(run_id,bvid));`);
  const rows=runId=>db.prepare('SELECT * FROM v04_candidates WHERE run_id=? ORDER BY rowid').all(runId)
    .map(({data,...row})=>({...row,data:JSON.parse(data)}));
  function save(row, state, data={}) {
    const next = {...row.data,...data};
    db.prepare('UPDATE v04_candidates SET state=?,data=? WHERE run_id=? AND bvid=?')
      .run(state,JSON.stringify(next),row.run_id,row.bvid);
    row.state = state;
    row.data = next;
  }
  const dependency = (row, scope) => `pipeline:${scope}:${row.run_id}:${row.bvid}`;
  const sourceAudit = runId => {
    const row=db.prepare('SELECT source_audit FROM v04_runs WHERE id=?').get(runId);
    return row ? JSON.parse(row.source_audit) : null;
  };
  function classification(runId, create=false) {
    const saved=db.prepare('SELECT snapshot FROM v05_taxonomies WHERE run_id=?').get(runId);
    if(saved)return JSON.parse(saved.snapshot);
    if(!create)return null;
    const existing = db.prepare('SELECT 1 FROM v04_candidates WHERE run_id=? LIMIT 1').get(runId);
    const snapshot=taxonomySnapshot(existing ? readLegacyTaxonomy() : readTaxonomy());
    db.prepare('INSERT INTO v05_taxonomies VALUES (?,?)').run(runId,JSON.stringify(snapshot));
    return snapshot;
  }
  function setRunTaxonomy(runId,markdown) {
    const snapshot=taxonomySnapshot(markdown);
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior=classification(runId);
      if(prior?.hash!==snapshot.hash) {
        if(prior || db.prepare('SELECT 1 FROM v04_candidates WHERE run_id=? LIMIT 1').get(runId)) {
          throw new Error('该批次已固定兴趣，请使用新的运行 ID');
        }
        db.prepare('INSERT INTO v05_taxonomies VALUES (?,?)').run(runId,JSON.stringify(snapshot));
      }
      db.exec('COMMIT');
    } catch(error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return snapshot;
  }
  function withRunLease(runId, work) {
    if (typeof runId !== 'string' || !/^[\w-]{1,80}$/.test(runId)) throw new Error('RUN_ID_REQUIRED');
    return withGpuLease(work, `${path}.${runId}.lock`).catch(error => {
      if (error.errcode === 5) throw new Error('RUN_BUSY_RETRY_SAME_ID');
      throw error;
    });
  }
  function previousFailure(row, stage, page) {
    const failure = row.data.evidence_failure;
    if (failure?.stage === stage && (failure.page ?? null) === page) {
      // Earlier versions marked this metadata error as non-retryable.
      if (failure.retryable === false && failure.attempts === 1 && isFullMetadataToolError(stage, failure.code)) {
        return {...failure,retryable:true};
      }
      return failure;
    }
    if (!failure && row.data.error &&
        (stage === 'intro' && row.state === 'INTRO_EVIDENCE_PENDING' ||
         stage === 'full-metadata' && row.state === 'FULL_EVIDENCE_UNAVAILABLE')) {
      return { attempts: 1, retryable: temporaryEvidence(row.data.error,stage) };
    }
    return { attempts: 0, retryable: true };
  }
  function canAcquire(row, stage, page) {
    const {attempts,retryable} = previousFailure(row,stage,page);
    return retryable && attempts < evidenceAttempts;
  }
  function beginEvidence(row, stage, page, state) {
    const attempts = previousFailure(row,stage,page).attempts + 1;
    save(row,state,{error:'INTERRUPTED', evidence_failure:{stage,page,attempts,code:'INTERRUPTED',
      retryable:true,started_at:Date.now()}});
  }
  function evidenceFailed(row, state, evidence) {
    const code = evidence.error_code ?? 'EVIDENCE_UNAVAILABLE';
    const detail = evidence.media_error ?? null;
    const failure = row.data.evidence_failure;
    save(row,state,{error:code,evidence_failure:{...failure,code,media_error:detail,
      platform_error:evidence.platform_error??null,retryable:temporaryEvidence(detail??code,failure?.stage)}});
  }
  function seed(runId, candidates, historical=false, audit=null) {
    if (!Array.isArray(candidates) || (!audit&&!candidates.length) || candidates.some(o=>!/^BV[A-Za-z0-9]{10}$/.test(o?.bvid)||
      typeof o.title !== 'string'||!o.title.trim()||!['home_feed','following_recent'].includes(o.source))) {
      throw new Error('INVALID_DISCOVERY_INPUT');
    }
    const history=openHistory(historyPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (audit && db.prepare('SELECT 1 FROM v04_candidates WHERE run_id=? LIMIT 1').get(runId)) {
          db.exec('COMMIT');
          return status(runId);
        }
        db.prepare(`INSERT INTO v04_runs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET source_audit=excluded.source_audit
          WHERE NOT EXISTS (SELECT 1 FROM v04_candidates WHERE run_id=excluded.id)`).run(runId,JSON.stringify(audit));
        const snapshot=agent ? classification(runId,true) : null;
        const add=db.prepare('INSERT OR IGNORE INTO v04_candidates VALUES (?,?,?,?)');
        const readCandidate=db.prepare('SELECT * FROM v04_candidates WHERE run_id=? AND bvid=?');
        const defaultHash=legacyTaxonomyHashes.has(snapshot?.hash)?snapshot.hash:null;
        const previousCandidate=db.prepare(`SELECT 1 FROM v04_candidates candidate
          LEFT JOIN v05_taxonomies taxonomy ON taxonomy.run_id=candidate.run_id
          LEFT JOIN full_review_tasks review ON review.id=json_extract(candidate.data,'$.review_id')
          WHERE candidate.bvid=? AND candidate.run_id<>? AND (
            ? IS NULL OR CASE
              WHEN candidate.state='SKIPPED' OR (candidate.state='REJECTED'
                AND json_type(review.output,'$.result.v2_subcategory')='null')
              THEN COALESCE(json_extract(taxonomy.snapshot,'$.hash'),?)=?
              ELSE candidate.state<>'HISTORY_EXCLUDED'
            END) LIMIT 1`);
        for(const v of candidates) {
          const state=historical&&(snapshot?.codes.includes(v.subcategory) ?? activeSubcategories.has(v.subcategory))?'FULL_EVIDENCE_PENDING':
            history.lookup(v.bvid).skip||previousCandidate.get(v.bvid,runId,snapshot?.hash??null,defaultHash,snapshot?.hash??null)?'HISTORY_EXCLUDED':'DISCOVERED';
          const {bvid,title,source,sources,author,duration_seconds,published_at,stats,subcategory,pages,hash}=v;
          add.run(runId,bvid,state,JSON.stringify({title:title.slice(0,250),source,sources:sources??[source],author,
            duration_seconds,published_at,stats,subcategory,pages,hash,taxonomy_hash:snapshot?.hash,seed_source:historical?'V0.3_PASS':'DISCOVERY'}));
          const raw=readCandidate.get(runId,bvid);
          const existing={...raw,data:JSON.parse(raw.data)};
          const allSources=[...new Set([...existing.data.sources,...(sources??[source])])];
          if(allSources.length!==existing.data.sources.length)save(existing,existing.state,{sources:allSources});
        }
        db.exec('COMMIT');
      } catch(error) {db.exec('ROLLBACK');throw error;}
    } finally {history.db.close();}
    return status(runId);
  }
  function synchronize(runId) {
    for(const row of rows(runId)){
      let review=row.data.review_id ? full.get(row.data.review_id) : fullWork.has(row.state) ? full.find(runId,row.bvid) : null;
      if(review?.state==='SUPERSEDED') review=full.find(runId,row.bvid);
      if(review) {
        const heldPages=review.state==='PENDING_GPT_REVIEW'?full.heldPages(review):[];
        for(const part of heldPages) if(!cache.identityHold(part.hash))
          cache.holdIdentity(part.hash,'INDEPENDENT_INTRO_AUDIO_DISAGREES');
        const held=heldPages.length>0;
        const state=held?'SUBTITLE_IDENTITY_HOLD':review.state;
        const reason=held?'SUBTITLE_IDENTITY_HOLD':
          state==='NEEDS_EVIDENCE' ? review.output?.result?.blocker??'REVIEW_EVIDENCE_PENDING' : null;
        const subcategory=review.output?.result.v2_subcategory ?? row.data.subcategory;
        if(state!==row.state||row.data.review_id!==review.id||row.data.error!==reason||row.data.subcategory!==subcategory) {
          save(row,state,{review_id:review.id,subcategory,error:reason,evidence_failure:null});
        }
        cache.release(dependency(row,'full'));
        continue;
      }
    }
  }
  function status(runId) {
    synchronize(runId);
    const data=rows(runId);
    const counts=data.reduce((m,x)=>(m[x.state]=(m[x.state]??0)+1,m),{});
    const countStates = states => [...states].reduce((total,state)=>total+(counts[state]??0),0);
    const complete=data.length>0&&!sourceAudit(runId)?.error&&data.every(x=>terminal.has(x.state));
    const summary={finished:countStates(terminal),filtered:(counts.SKIPPED??0)+(counts.REJECTED??0),
      unprocessed:counts.DISCOVERED??0,
      needs_evidence:countStates(evidenceWait),pending_gpt_preview:counts.PENDING_AGENT_PREVIEW??0,
      pending_gpt_review:counts.PENDING_GPT_REVIEW??0,
      preview_uncertain:counts.NEEDS_MORE_EVIDENCE??0,
      pending_preview_recheck:agent?data.filter(canRecheckJev).length:0,
      preview_rechecked:data.filter(row=>row.data.jev_recheck).length};
    return {run_id:runId,total:data.length,counts,complete,outcome:complete?'COMPLETE':'PARTIAL',summary,source_audit:sourceAudit(runId),
      taxonomy_hash:classification(runId)?.hash,
      candidates:data.map(({bvid,state,data})=>({bvid,state,error:data.error,evidence_failure:data.evidence_failure,
        ...(agent?{initial_preview:data.agent_decision?.decision,preview_evidence:data.intro_source,review_id:data.review_id}:{})}))};
  }
  function queueAgentPreview(row, evidence, unavailable) {
    const introHash = evidence?.transcript_hash ?? null;
    if (introHash) cache.pin(dependency(row,'intro'),introHash);
    save(row,'PENDING_AGENT_PREVIEW',{intro_hash:introHash,intro_source:evidence?.source??null,
      intro_unavailable:unavailable??null,error:null,evidence_failure:null,
      agent_task_id:'preview-'+digest([row.run_id,row.bvid,classification(row.run_id).hash,introHash])});
  }
  async function screenAgent(runId, signal) {
    return withRunLease(runId,async()=>{
      synchronize(runId);
      classification(runId,true);
      const waiting = rows(runId).filter(row => introWork.has(row.state) ||
        row.state==='EVIDENCE_PENDING' ||
        row.state==='NEEDS_MORE_EVIDENCE' && !row.data.review_id && !row.data.agent_decision);
      const online = [];
      for(const row of waiting) {
        if(signal?.aborted)break;
        const evidence=cache.read(row.data.intro_hash??'');
        if(evidence?.status==='EVIDENCE_READY' && !evidence.truncated)queueAgentPreview(row,evidence);
        else if(canAcquire(row,'intro',1))online.push(row);
        else queueAgentPreview(row,null,row.data.error);
      }
      if(online.length && !signal?.aborted)await withMcp(async mcp=>{
        for(const row of online) {
          if(signal?.aborted)break;
          beginEvidence(row,'intro',1,'INTRO_EVIDENCE_PENDING');
          const evidence=await acquireEvidence(row.bvid,1,'intro',{mcp,cache});
          if(signal?.aborted)break;
          if(evidence.status==='EVIDENCE_READY')queueAgentPreview(row,evidence);
          else queueAgentPreview(row,null,evidence.error_code);
        }
      });
      return status(runId);
    });
  }
  function agentPreview(runId) {
    const snapshot = classification(runId);
    if (!snapshot) throw new Error('UNKNOWN_AGENT_RUN');
    const tasks = rows(runId).filter(row=>row.state==='PENDING_AGENT_PREVIEW').slice(0,15).map(({bvid,data})=>{
      const evidence = data.intro_hash && cache.read(data.intro_hash);
      if(data.intro_hash && !evidence)throw new Error('AGENT_INTRO_EVIDENCE_MISSING');
      return {task_id:data.agent_task_id,bvid,title:data.title,author:data.author??null,
        source:data.intro_source,unavailable:data.intro_unavailable,subtitles:evidence?.segments??[]};
    });
    return {taxonomy_hash:snapshot.hash, tasks};
  }
  function importAgentPreview(runId, results, reviewer, {summarize=true,jevAudit}={}) {
    const snapshot=classification(runId);
    if(!snapshot || typeof reviewer!=='string' || !reviewer.trim() || reviewer.length>80 ||
        !Array.isArray(results) || results.length<1 || results.length>15 ||
        new Set(results.map(item=>item?.task_id)).size!==results.length)throw new Error('INVALID_AGENT_PREVIEW');
    db.exec('BEGIN IMMEDIATE');
    const release=[];
    try {
      const queue = new Map(rows(runId).filter(row=>row.data.agent_task_id).map(row=>[row.data.agent_task_id,row]));
      for(const item of results) {
        const row=queue.get(item?.task_id);
        const valid=item && Object.keys(item).length===4 &&
          ['PASS_V2','SKIPPED','NEEDS_MORE_EVIDENCE'].includes(item.decision) &&
          typeof item.reason==='string' && item.reason.trim() && item.reason.length<=180 &&
          (item.decision==='PASS_V2' ? snapshot.codes.includes(item.subcategory) : item.subcategory===null);
        if(!row || !valid)throw new Error('INVALID_AGENT_PREVIEW');
        const decision={decision:item.decision,subcategory:item.subcategory,reason:item.reason,reviewer};
        if(row.data.agent_decision) {
          if(digest(row.data.agent_decision)!==digest(decision))throw new Error('AGENT_PREVIEW_CONFLICT');
        } else {
          if(row.state!=='PENDING_AGENT_PREVIEW')throw new Error('INVALID_AGENT_PREVIEW');
          save(row,item.decision==='PASS_V2'?'FULL_EVIDENCE_PENDING':item.decision,{
            subcategory:item.subcategory,agent_decision:decision,
            ...(jevAudit?{jev_preview_audit:jevAudit}:{}),
            error:item.decision==='NEEDS_MORE_EVIDENCE'?(row.data.intro_unavailable??'AGENT_REQUESTED_EVIDENCE'):null,
          });
        }
        release.push(dependency(row,'intro'));
      }
      db.exec('COMMIT');
    } catch(error) {
      db.exec('ROLLBACK');
      throw error;
    }
    for(const key of release)cache.release(key);
    if(summarize)return status(runId);
  }
  function previewWithJev(runId,signal,limit) {
    return withRunLease(runId,()=>runJevPreview({classification,agentPreview,importAgentPreview,status},
      runId,{fetchImpl,signal,limit}));
  }
  async function judgePreviewAgain(row,snapshot,signal,{repair=false}={}) {
    const record=repair?'preview_repair':'jev_recheck';
    let evidence=row.data.intro_hash && cache.read(row.data.intro_hash);
    const forceAsr=repair || Boolean(row.data.invalid_intro) ||
      (row.data.intro_source==='ai_subtitle' && !row.data.jev_evidence_retry);
    if(forceAsr && !row.data.invalid_intro) {
      save(row,'NEEDS_MORE_EVIDENCE',{
        invalid_intro:{hash:row.data.intro_hash??null,source:row.data.intro_source??null,
          reason:repair?'USER_REPORTED_SUBTITLE_MISMATCH':'UNCERTAIN_AI_SUBTITLE'},
        intro_hash:null,intro_source:null,subcategory:null,error:'PREVIEW_ASR_REPAIR_PENDING',
      });
      evidence=null;
    }
    if(!jevIntroText(evidence?.segments??[]).length && (forceAsr || !row.data.jev_evidence_retry)) {
      const refreshed=await withMcp(mcp=>acquireEvidence(row.bvid,1,'intro',{
        mcp,cache,refresh:true,platformMismatch:forceAsr,
      }));
      if(signal?.aborted)return null;
      const usable=refreshed.status==='EVIDENCE_READY' && (!forceAsr || refreshed.source==='asr') &&
        jevIntroText(refreshed.segments??[]).length>0;
      const code=refreshed.error_code??'EVIDENCE_EMPTY';
      if(forceAsr && !usable) {
        const result={decision:'NEEDS_MORE_EVIDENCE',subcategory:null,reason:'本机 ASR 未取得可用片头。'};
        const error={code,media_error:refreshed.media_error??null};
        save(row,'NEEDS_MORE_EVIDENCE',{[record]:result,error:code,jev_evidence_retry:code,preview_asr_failure:error});
        cache.release(dependency(row,'intro'));
        return {...result,bvid:row.bvid,source:null,error};
      }
      if(usable) {
        evidence=refreshed;
        cache.pin(dependency(row,'intro'),refreshed.transcript_hash);
      }
      save(row,row.state,{jev_evidence_retry:usable?'EVIDENCE_READY':code,
        ...(usable?{intro_hash:refreshed.transcript_hash,intro_source:refreshed.source,intro_unavailable:null}:{}),
        ...(forceAsr?{preview_asr_failure:null,error:'PREVIEW_ASR_JEV_PENDING'}:{}),
      });
    }
    const {result,reviewer,audit}=await classifyJevPreview({
      task_id:row.data.agent_task_id,title:row.data.title,author:row.data.author??null,
      subtitles:evidence?.segments??[],
    },snapshot,{fetchImpl,signal,recheck:true});
    const {decision,subcategory,reason}=result;
    save(row,decision==='PASS_V2'?'FULL_EVIDENCE_PENDING':decision,{
      subcategory,[record]:{decision,subcategory,reason,reviewer,audit},
      ...(forceAsr?{force_full_asr:true}:{}),
      error:decision==='NEEDS_MORE_EVIDENCE'?
        (audit.has_intro?'JEV_RECHECK_UNCERTAIN':row.data.jev_evidence_retry??'JEV_RECHECK_NO_INTRO'):null,
    });
    cache.release(dependency(row,'intro'));
    return {bvid:row.bvid,decision,subcategory,reason,source:evidence?.source??null};
  }
  async function recheckJevPreview(runId,signal,limit=Infinity) {
    return withRunLease(runId,async()=>{
      synchronize(runId);
      const waiting=rows(runId).filter(canRecheckJev).slice(0,limit);
      const snapshot=classification(runId);
      let processed=0;
      for(const row of waiting) {
        if(signal?.aborted || !await judgePreviewAgain(row,snapshot,signal))break;
        processed++;
      }
      return {...status(runId),jev_rechecked:processed};
    });
  }
  async function repairPreviewEvidence(runId,bvid,signal) {
    if(!agent || !/^BV[A-Za-z0-9]{10}$/.test(bvid??''))throw new Error('INVALID_PREVIEW_REPAIR_BVID');
    return withRunLease(runId,async()=>{
      synchronize(runId);
      const row=rows(runId).find(candidate=>candidate.bvid===bvid);
      if(!row)throw new Error('UNKNOWN_CANDIDATE');
      if(row.data.review_id || !['SKIPPED','NEEDS_MORE_EVIDENCE','FULL_EVIDENCE_PENDING','FULL_EVIDENCE_UNAVAILABLE'].includes(row.state)
          || !row.data.agent_decision)throw new Error('PREVIEW_REPAIR_REQUIRES_NO_FULL_REVIEW');
      if(row.data.preview_repair?.audit && row.data.intro_source==='asr') {
        const {decision,subcategory,reason}=row.data.preview_repair;
        return {bvid,decision,subcategory,reason,source:'asr'};
      }
      if(fullWork.has(row.state))save(row,'NEEDS_MORE_EVIDENCE',{evidence_failure:null});
      const result=await judgePreviewAgain(row,classification(runId),signal,{repair:true});
      if(!result)throw new Error('PREVIEW_REPAIR_INTERRUPTED');
      return result;
    });
  }
  const screen = screenAgent;
  function enqueue(row,pages) {
    const task=full.enqueue({runId:row.run_id,bvid:row.bvid,title:row.data.title,subcategory:row.data.subcategory,pages,stats:row.data.stats,classification:agent?classification(row.run_id):null});
    save(row,task.state,{review_id:task.id,error:null,evidence_failure:null});
    cache.release(dependency(row,'full'));
  }
  function cachedFullPart(row,part) {
    const done=row.data.full_parts?.find(record=>record.page===part.page);
    const key=JSON.stringify([row.bvid,part.page,part.cid,part.duration,'full']);
    const saved=done&&cache.read(done.hash);
    const source=row.data.force_full_asr?'asr':null;
    const evidence=saved&&(!source||saved.source===source)&&!heldFullEvidence(cache,saved)?saved:cache.find(key,Date.now(),source);
    const checked={...part,hash:evidence?.transcript_hash};
    return verifiedFullPart(evidence,checked,row.bvid)&&!heldFullEvidence(cache,evidence) ? checked : null;
  }
  async function repairReviewEvidence(runId,id) {
    return withRunLease(runId,async()=>{
      const task=full.get(id);
      if(task?.run_id!==runId||task.state!=='PENDING_GPT_REVIEW')throw new Error('FULL_TASK_NOT_PENDING');
      const held=full.heldPages(task);
      if(!held.length)throw new Error('NO_REVIEW_IDENTITY_HOLD');
      const replacements=[];
      for(const part of held){
        const evidence=await getEvidence(task.bvid,part.page,'full',{cache,knownPart:part,platformMismatch:true,fullAsr:true});
        const checked={...part,hash:evidence.transcript_hash};
        if(!verifiedFullPart(evidence,checked,task.bvid))
          return {task_id:id,page:part.page,error:evidence.error_code??'FULL_EVIDENCE_INVALID',media_error:evidence.media_error??null};
        replacements.push(checked);
      }
      const successor=full.replaceHeldParts(id,replacements);
      synchronize(runId);
      return {task_id:successor.id,replaced:id,parts:replacements};
    });
  }
  async function reopenReview(runId,id) {
    return withRunLease(runId,async()=>{
      const successor=full.reopen(runId,id);
      const current=status(runId).candidates.find(row=>row.bvid===successor.bvid);
      return {task_id:current?.review_id??successor.id,reopened_from:id,bvid:successor.bvid,state:current?.state??successor.state};
    });
  }
  async function prepare(runId,signal,recheckFull=false) {
    return withRunLease(runId,async()=>{
      synchronize(runId);
      const online=[];
      for(const row of rows(runId).filter(r=>fullWork.has(r.state))){
        if(signal?.aborted)break;
        if (recheckFull) {
          const failure = row.data.evidence_failure;
          if (!row.data.full_evidence_recheck && failure?.stage === 'full-page' &&
              ['EVIDENCE_GAP','EVIDENCE_EMPTY','EVIDENCE_INVALID_TIMESTAMPS'].includes(failure.code)) online.push(row);
          continue;
        }
        const cached=row.data.pages?.map(page=>({...page,hash:page.hash??row.data.hash}));
        if(cached?.length&&cached.every(part=>{
          const evidence=cache.read(part.hash??'');
          return (!row.data.force_full_asr||evidence?.source==='asr') &&
            verifiedFullPart(evidence,part,row.bvid)&&!heldFullEvidence(cache,evidence);
        })){
          enqueue(row,cached);
          continue;
        }
        const catalog=row.data.full_catalog;
        if(catalog?.length){
          const parts=catalog.map(part=>cachedFullPart(row,part));
          const missing=catalog[parts.indexOf(null)];
          if(!missing){enqueue(row,parts);continue;}
          if(canAcquire(row,'full-page',missing.page))online.push(row);
        } else if(canAcquire(row,'full-metadata',null))online.push(row);
      }
      if(online.length&&!signal?.aborted)await withMcp(async mcp=>{
        for(const row of online){
          if(signal?.aborted)break;
          let pages=row.data.full_catalog;
          const original = recheckFull ? row.data.evidence_failure : null;
          if(!pages?.length || original){
            if (!original) beginEvidence(row,'full-metadata',null,'FULL_EVIDENCE_UNAVAILABLE');
            let meta;
            try { meta=await mcp.call('get_video_metadata',{bvid_or_url:row.bvid}); }
            catch { meta={ok:false,code:'MCP_EVIDENCE_REQUEST_FAILED'}; }
            const returned = meta.value?.pages;
            const valid = meta.ok && meta.value?.bvid === row.bvid && Array.isArray(returned) &&
              returned.length && returned.every((part,index)=>part?.page===index+1&&Number.isSafeInteger(part.cid)&&part.cid>0&&
                Number.isFinite(part.duration)&&part.duration>0);
            const live = valid ? returned.map(({page,cid,duration})=>({page,cid,duration})) : null;
            if (!live || (original && pages && JSON.stringify(pages) !== JSON.stringify(live))) {
              const error_code = live ? 'FULL_CATALOG_MISMATCH' : meta.code ?? 'FULL_METADATA_UNAVAILABLE';
              evidenceFailed(row,'FULL_EVIDENCE_UNAVAILABLE',{error_code});
              if (original) save(row,row.state,{full_evidence_recheck:{original,result:error_code}});
              continue;
            }
            pages=live;
            save(row,original?'FULL_EVIDENCE_UNAVAILABLE':'FULL_EVIDENCE_PENDING',{
              full_catalog:pages,stats:meta.value.stats??row.data.stats,error:original?.code??null,
              evidence_failure:original});
          }
          const parts=[];
          for(const part of pages){
            if(signal?.aborted)break;
            const target = original?.page === part.page;
            const inspectPriorAsr = target && (original.code === 'EVIDENCE_EMPTY' ||
              (original.code === 'EVIDENCE_INVALID_TIMESTAMPS' && Boolean(original.platform_error)));
            const cached = inspectPriorAsr ? null : cachedFullPart(row,part);
            if(cached){
              cache.pin(dependency(row,'full'),cached.hash);
              parts.push(cached);
              // Keep a later page's failure intact while walking the completed prefix.
              save(row,row.state,{full_parts:parts});
              continue;
            }
            if(!target&&!canAcquire(row,'full-page',part.page))break;
            if(!target)beginEvidence(row,'full-page',part.page,'FULL_EVIDENCE_UNAVAILABLE');
            const evidence=await acquireEvidence(row.bvid,part.page,'full',{mcp,cache,knownPart:part,fullAsr:true,
              platformMismatch:Boolean(row.data.force_full_asr),probeEmptyAsr:target&&original.code==='EVIDENCE_EMPTY',inspectPriorAsr});
            if(target&&signal?.aborted)break;
            if(target)beginEvidence(row,'full-page',part.page,'FULL_EVIDENCE_UNAVAILABLE');
            const checked={...part,hash:evidence.transcript_hash};
            const valid = (!row.data.force_full_asr || evidence.source==='asr') &&
              verifiedFullPart(evidence,checked,row.bvid);
            if (original) {
              const { source, platform_error, media_error, asr_check, timestamp_issues, invalid_cue_count,
                timestamp_repairs, repaired_cue_count, segments } = evidence;
              const record = { page:part.page,cid:part.cid,duration:part.duration,source,
                result:valid?'EVIDENCE_READY':evidence.error_code??'FULL_EVIDENCE_INVALID',
                platform_error,media_error,asr_check,timestamp_issues,invalid_cue_count,timestamp_repairs,repaired_cue_count,
                cue_count:segments.length };
              const check = row.data.full_evidence_recheck ?? {original,pages:[]};
              save(row,row.state,{full_evidence_recheck:{...check,pages:[...check.pages,record]}});
            }
            if(!valid){
              evidenceFailed(row,'FULL_EVIDENCE_UNAVAILABLE',{...evidence,error_code:evidence.error_code??'FULL_EVIDENCE_INVALID'});
              break;
            }
            cache.pin(dependency(row,'full'),checked.hash);
            parts.push(checked);
            save(row,'FULL_EVIDENCE_PENDING',{full_parts:parts,error:null,evidence_failure:null});
          }
          if(parts.length===pages.length)enqueue(row,parts);
          if(['GPU_LEASE_BUSY'].includes(row.data.evidence_failure?.media_error))break;
        }
      });
      return status(runId);
    });
  }
  async function resume(runId,signal) {
    const current=status(runId);
    const updated=agent||current.candidates.some(row=>introWork.has(row.state))
      ? await screen(runId,signal):current;
    if(agent && updated.counts.PENDING_AGENT_PREVIEW)await previewWithJev(runId,signal);
    if(agent && !signal?.aborted)await recheckJevPreview(runId,signal);
    return await prepare(runId,signal);
  }
  function evaluationPreview(runId) {
    const snapshot = classification(runId);
    if (!snapshot) throw new Error('UNKNOWN_AGENT_RUN');
    return {run_id:runId,taxonomy_hash:snapshot.hash,candidates:rows(runId).map(({bvid,state,data})=>({
      bvid,title:data.title,author:data.author,source:data.source,preview_source:data.intro_source,
      first_decision:data.agent_decision?.decision??null,subcategory:data.agent_decision?.subcategory??null,
      reason:data.agent_decision?.reason??null,state,
      jev_preview_audit:data.jev_preview_audit??null,jev_recheck:data.jev_recheck??null,
      jev_evidence_retry:data.jev_evidence_retry??null,invalid_intro:data.invalid_intro??null,
      preview_repair:data.preview_repair??null,preview_asr_failure:data.preview_asr_failure??null,
      subtitles:data.intro_hash?cache.read(data.intro_hash)?.segments??[]:[],
    }))};
  }
  function recordFeedback(runId,bvid,status) {
    const candidate=rows(runId).find(row=>row.bvid===bvid);
    if (!candidate) throw new Error('UNKNOWN_CANDIDATE');
    if (!['想看','已看','不感兴趣'].includes(status)) throw new Error('INVALID_FEEDBACK');
    const history=openHistory(historyPath);
    try {
      const current=history.lookup(bvid);
      if (current.user_status===status) return {bvid,status,inserted:false};
      history.start(runId,{},'0.5');
      history.discover(runId,[{...candidate.data,bvid}]);
      const event={type:'feedback',event_id:digest([runId,bvid,status,current.feedback[0]?.event_id]),
        bvid,run_id:runId,status,replaces:current.feedback.find(item=>item.status)?.event_id};
      return {bvid,status,...history.record(event)};
    } finally {history.db.close();}
  }
  function report(runId) {
    const current=status(runId);
    const history=openHistory(historyPath);
    try {
      const eligible=rows(runId).filter(x=>x.state==='FULL_READ').map(x=>({row:x,task:full.get(x.data.review_id)}))
        .filter(({row,task})=>task.output.score.eligible&&!task.input.parts.some(part=>cache.identityHold(part.hash))&&
          !history.lookup(row.bvid,task.output.result.claims,task.output.result.version_scope).skip);
      const previousClaims = new Map();
      if (agent) for (const prior of db.prepare(`SELECT task.output FROM v04_recommendations rec
        JOIN v04_candidates candidate USING (run_id,bvid)
        JOIN full_review_tasks task ON task.id=json_extract(candidate.data,'$.review_id')
        WHERE rec.run_id<>? AND task.output<>'null'`).iterate(runId)) {
        const {result} = JSON.parse(prior.output);
        const keys = previousClaims.get(result.version_scope) ?? new Set();
        for (const key of result.claims.map(claimKey)) if (key) keys.add(key);
        previousClaims.set(result.version_scope,keys);
      }
      const claims=new Set();
      const recommended=[];
      for(const {row,task} of eligible.sort((a,b)=>b.task.output.score.total_score-a.task.output.score.total_score)) {
        const keys=task.output.result.claims.map(claimKey).filter(Boolean);
        if(keys.some(x=>claims.has(x)||previousClaims.get(task.output.result.version_scope)?.has(x))||history.lookup(row.bvid,task.output.result.claims,task.output.result.version_scope).claim_matches.length)continue;
        keys.forEach(x=>claims.add(x));
        recommended.push({bvid:row.bvid,title:row.data.title,data:row.data,output:task.output});
        if(recommended.length===8)break;
      }
      if(current.complete) {
        const record=db.prepare('INSERT OR IGNORE INTO v04_recommendations VALUES (?,?)');
        for(const row of recommended)record.run(runId,row.bvid);
      }
      return {...current,recommended};
    }finally{history.db.close();}
  }
  return {seed,screen,resume,previewWithJev,recheckJevPreview,repairPreviewEvidence,agentPreview,importAgentPreview,classification,setRunTaxonomy,evaluationPreview,recordFeedback,prepare,repairReviewEvidence,reopenReview,status,report,full,cache,close(){db.close();full.close();cache.close();}};
}

export async function main([action,runId,arg,extra,reason], {agent=true}={}) {
  if(typeof runId!=='string'||!/^[\w-]{1,80}$/.test(runId))throw new Error('RUN_ID_REQUIRED');
  const engine=openPipeline(undefined,undefined,{agent});
  const ctrl=new AbortController();
  const abort=()=>ctrl.abort();
  process.once('SIGINT',abort);
  try {
    switch(action){
      case 'evaluation-preview': return engine.evaluationPreview(runId);
      case 'feedback': return engine.recordFeedback(runId,arg,extra);
      case 'run-interests': {
        const markdown=editInterests(currentTaxonomy(),'set',readInterestInput(arg));
        const snapshot=engine.setRunTaxonomy(runId,markdown);
        return {run_id:runId,taxonomy_hash:snapshot.hash,...listInterests(markdown)};
      }
      case 'taxonomy': return {...(engine.classification(runId)??taxonomySnapshot(currentTaxonomy())),
        preview_rubric:readFileSync(join(root,'prompts','agent-preview-v05.md'),'utf8')};
      case 'preview':
      case 'recheck-preview': {
        const limit=arg===undefined?Infinity:Number(arg);
        if(!agent || (arg!==undefined && (!/^\d+$/.test(arg)||!Number.isSafeInteger(limit)||limit<1))) {
          throw new Error('INVALID_JEV_PREVIEW_LIMIT');
        }
        return action==='preview'?await engine.previewWithJev(runId,ctrl.signal,limit):
          await engine.recheckJevPreview(runId,ctrl.signal,limit);
      }
      case 'repair-preview-evidence': return await engine.repairPreviewEvidence(runId,arg,ctrl.signal);
      case 'preview-queue': return engine.agentPreview(runId);
      case 'import-preview': return engine.importAgentPreview(runId,read(arg),extra);
      case 'doctor': return {node:process.version,backend:'agent',preview_backend:'jev',
        jev_configured:!!process.env.TYPESAFE_API_KEY?.trim(),taxonomy:taxonomySnapshot(currentTaxonomy()).hash};
      case 'discover': {
        if(!/^\d+$/.test(arg??'')||!/^\d+$/.test(extra??''))throw new Error('EXPLICIT_HOME_AND_FOLLOWING_LIMITS_REQUIRED');
        const existing=engine.status(runId);
        if(existing.total)return existing;
        const {candidates,audit} = await discoverBatch(Number(arg),Number(extra),{
          target:agent&&reason!==undefined?Number(reason):null,signal:ctrl.signal,
        });
        return engine.seed(runId,candidates,false,audit);
      }
      case 'seed-history': return engine.seed(runId,read(arg),true);
      case 'status': return engine.status(runId);
      case 'screen': return await engine.screen(runId,ctrl.signal);
      case 'prepare':
      case 'prepare-full': return await engine.prepare(runId,ctrl.signal);
      case 'recheck-full-evidence': return await engine.prepare(runId,ctrl.signal,true);
      case 'resume': return await engine.resume(runId,ctrl.signal);
      case 'review-batch': return packReviewBatch(engine.full,runId);
      case 'review-queue': return engine.full.list(runId).filter(x=>x.state==='PENDING_GPT_REVIEW'&&!engine.full.heldPages(x).length)
        .slice(0,fullReviewBatchSize)
        .map(x=>agent?{task_id:x.id,bvid:x.bvid,title:x.input.title,parts:x.input.parts.length}:engine.full.packet(x.id));
      case 'read-review': {
        const task=engine.full.get(arg);
        if(task?.run_id!==runId)throw new Error('UNKNOWN_FULL_TASK');
        if(engine.full.heldPages(task).length)throw new Error('SUBTITLE_IDENTITY_HOLD');
        const packet=engine.full.packet(arg);
        if(task.input.parts.length>1)return {packet,progress:engine.full.progress(arg)};
        const material=engine.full.material(task);
        return agent && material[0].segments.length>160
          ? {packet,progress:engine.full.progress(arg),range_size:160,segments:material[0].segments.length}
          : {packet,material};
      }
      case 'read-review-part': {
        if(engine.full.get(arg)?.run_id!==runId)throw new Error('UNKNOWN_FULL_TASK');
        const result=engine.full.readPart(arg,Number(extra));
        if(!agent||!result.material)return result;
        const offset=reason===undefined?0:Number(reason);
        const segments=result.material.segments;
        if(!Number.isSafeInteger(offset)||offset<0||offset>=segments.length)throw new Error('INVALID_REVIEW_OFFSET');
        return {...result,material:{...result.material,segments:segments.slice(offset,offset+160)},
          offset,next_offset:offset+160<segments.length?offset+160:null};
      }
      case 'save-review-parts': {
        const batch=read(arg);
        if(engine.full.get(batch?.task_id)?.run_id!==runId)throw new Error('UNKNOWN_FULL_TASK');
        const progress=engine.full.completeParts(batch.task_id,batch.parts,extra);
        return {task_id:batch.task_id,completed:progress.filter(p=>p.state==='COMPLETE').length,total:progress.length};
      }
      case 'hold-review-part': {
        const task=engine.full.get(arg);
        const part=task?.input.parts.find(p=>p.page===Number(extra));
        if(task?.run_id!==runId||!part||task.state!=='PENDING_GPT_REVIEW')throw new Error('FULL_TASK_NOT_PENDING');
        engine.cache.holdIdentity(part.hash,reason);
        return {task_id:task.id,page:part.page,state:'SUBTITLE_IDENTITY_HOLD'};
      }
      case 'repair-review-evidence': return await engine.repairReviewEvidence(runId,arg);
      case 'reopen-review': return await engine.reopenReview(runId,arg);
      case 'import-review': {
        const batch=read(arg);
        if(!Array.isArray(batch)||batch.length<1||batch.length>fullReviewBatchSize||
          batch.some(x=>engine.full.get(x.task_id)?.run_id!==runId))throw new Error('INVALID_REVIEW_BATCH');
        return batch.map(x=>engine.full.import(x.task_id,x.result,extra));
      }
      case 'cleanup': return engine.cache.cleanup();
      case 'report': {
        const report=engine.report(runId);
        const dir=join(root,'runs',runId);
        mkdirSync(dir,{recursive:true});
        const {finished,filtered,unprocessed,needs_evidence,pending_gpt_preview,pending_gpt_review,
          preview_uncertain,pending_preview_recheck,preview_rechecked}=report.summary;
        const recommendations=['## 整片推荐','',
          ...(report.recommended.length ? report.recommended.map(({bvid,title,output})=>{
            const url='https://www.bilibili.com/video/'+bvid+'/';
            return '- ['+safe(title)+']('+url+') · '+output.score.base_score+'/10 + '+output.score.bonus_score+' · '+safe(output.result.whole_video_value);
          }) : ['当前没有达到推荐条件的视频。']),
        ];
        const coverage=['## 本轮覆盖','',
          `- 已处理 ${finished}/${report.total}，其中已跳过或淘汰 ${filtered}`,
          `- 未开始 ${unprocessed}，初筛待定 ${preview_uncertain}（待 Jev 复核 ${pending_preview_recheck}），已复核 ${preview_rechecked}`,
          `- 其他待补证据 ${needs_evidence-preview_uncertain}`,
          `- 待 Jev 片头初筛 ${pending_gpt_preview}，待 Agent 全文精读 ${pending_gpt_review}`,'',
          ...(report.source_audit?[
            `- 发现 首页 ${report.source_audit.home?.received??'未知'}/${report.source_audit.home?.requested??'未知'}，关注 ${report.source_audit.following?.received??'未知'}/${report.source_audit.following?.requested??'未知'}`,
            ...(report.source_audit.error?['- 发现失败 '+safe(report.source_audit.error.code)]:[]),'']:[]),
          ...Object.entries(report.counts).map(([state,count])=>'- '+state+' '+count),
        ];
        const markdown=['# ScrollLess','',report.outcome,'',...recommendations,'',...coverage].join('\n')+'\n';
        writeFileSync(join(dir,'report.md'),markdown);
        writeFileSync(join(dir,'audit.json'),JSON.stringify(report,null,2)+'\n');
        return {file:join(dir,'report.md'),complete:report.complete,outcome:report.outcome,summary:report.summary,
          recommended:report.recommended.length};
      }
      default: throw new Error('UNKNOWN_COMMAND');
    }
  }finally{process.removeListener('SIGINT',abort);engine.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  console.log(JSON.stringify(await main(process.argv.slice(2)),null,2));
}
