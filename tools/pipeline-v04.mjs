import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openEvidenceCache } from './cache-v04.mjs';
import { discoverBatch } from './discovery-batch-v05.mjs';
import { packReviewBatch } from './agent-review-v05.mjs';
import { editInterests, listInterests, readInterestInput } from './interests-v05.mjs';
import { runJevPreview } from './jev-preview-v05.mjs';
import { getEvidence, heldFullEvidence } from './evidence-v04.mjs';
import { withBilibiliMcp } from './mcp-stdio-v04.mjs';
import { createPreviewClassifier, loadPreviewRouting, previewPromptVersion } from './ollama-preview-v04.mjs';
import { openQwenPreviewStore } from './qwen-preview-store-v04.mjs';
import { claimPreviewAdjudication, importPreviewAdjudication, sampleSkippedPreview } from './preview-adjudication-v04.mjs';
import { digest, openReviewQueue, routing, verifiedFullPart } from './review-queue-v04.mjs';
import { withGpuLease } from './gpu-v04.mjs';
import { openHistory, privateDb } from './history.mjs';
import { activeSubcategories } from './whole-video.mjs';
import { readTaxonomy as currentTaxonomy, readLegacyTaxonomy, legacyTaxonomyHashes, taxonomySnapshot } from './taxonomy-v05.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const cachePath = join(root,'.video-scout','cache','transcripts','evidence-v04.sqlite');
const localEndpoint = () => process.env.VIDEO_SCOUT_OLLAMA_ENDPOINT ?? routing.ollama.endpoint;
const read = x => JSON.parse(readFileSync(x,'utf8').replace(/^\uFEFF/,''));
const safe = x => String(x??'').replace(/[\r\n<>|]/g,' ').replace(/[[\]]/g,'');
const claimKey = x => x.normalize('NFKC').toLowerCase().replace(/\s/g,'');
const terminal = new Set(['SKIPPED','HISTORY_EXCLUDED','FULL_READ','REJECTED']);
const introWork = new Set(['DISCOVERED', 'INTRO_EVIDENCE_PENDING', 'QWEN_PAUSED']);
const fullWork = new Set(['FULL_EVIDENCE_PENDING', 'FULL_EVIDENCE_UNAVAILABLE']);
const previewWait = new Set(['PENDING_GPT_PREVIEW_ADJUDICATION', 'PREVIEW_ADJUDICATING']);
const evidenceWait = new Set(['INTRO_EVIDENCE_PENDING','FULL_EVIDENCE_PENDING','FULL_EVIDENCE_UNAVAILABLE',
  'NEEDS_EVIDENCE','EVIDENCE_PENDING','NEEDS_MORE_EVIDENCE','SUBTITLE_IDENTITY_HOLD']);
const failures = new Set(['QWEN_FAILED', 'QWEN_NEEDS_REPAIR']);
const evidenceAttempts = 2;
const temporaryErrors = new Set(['INTERRUPTED','MCP_EVIDENCE_REQUEST_FAILED','BILIBILI_API_ERROR',
  'RESOURCE_LIMIT','MEDIA_TIMEOUT','GPU_LEASE_BUSY','GPU_BUSY_WITH_OLLAMA','OLLAMA_GPU_STATUS_UNKNOWN']);
const temporaryEvidence = code => temporaryErrors.has(code) || /^(?:MEDIA_HTTP|MEDIA_RANGE_REFUSED|PLAYBACK_HTTP)_(?:429|5\d\d)$/.test(code);

export function openPipeline(path=cachePath,historyPath=privateDb,{withMcp=withBilibiliMcp,fetchImpl=globalThis.fetch,agent=false,readTaxonomy=currentTaxonomy}={}) {
  const cache=openEvidenceCache(path), preview=openQwenPreviewStore(path), full=openReviewQueue(path);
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
    if (failure?.stage === stage && failure.page === page) return failure;
    if (!failure && row.data.error &&
        (stage === 'intro' && row.state === 'INTRO_EVIDENCE_PENDING' ||
         stage === 'full-metadata' && row.state === 'FULL_EVIDENCE_UNAVAILABLE')) {
      return { attempts: 1, retryable: temporaryEvidence(row.data.error) };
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
    save(row,state,{error:code,evidence_failure:{...row.data.evidence_failure,code,media_error:detail,
      platform_error:evidence.platform_error??null,retryable:temporaryEvidence(detail??code)}});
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
  function applyPreview(row, result) {
    const decision = result.classification?.decision;
    const state = decision === 'PASS_V2' ? 'FULL_EVIDENCE_PENDING' :
      decision === 'NEEDS_REVIEW' ? 'PENDING_GPT_PREVIEW_ADJUDICATION' :
      decision === 'SKIPPED' ? 'SKIPPED' :
      result.state === 'EVIDENCE_PENDING' ? 'INTRO_EVIDENCE_PENDING' : result.state;
    save(row,state,{subcategory:result.classification?.subcategory,adjudication_id:result.adjudication_task_id,
      preview_id:result.task_id??row.data.preview_id,error:result.error_code??null});
    if(state!=='QWEN_PAUSED')cache.release(dependency(row,'intro'));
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
      if(introWork.has(row.state) || agent && failures.has(row.state)){
        const finished=preview.completedPreview(runId,row.bvid,row.data.intro_recovery ? previewPromptVersion : null);
        if(finished) applyPreview(row,{...finished.payload,task_id:finished.task_id,state:finished.state});
      }
      // An old adjudication can advance a candidate once. It cannot reset a subsequent evidence failure.
      if(!row.data.agent_decision&&(row.state==='SKIPPED'||previewWait.has(row.state))&&(row.data.adjudication_id||row.data.preview_id)){
        const id=row.data.adjudication_id??'adjudication-'+row.data.preview_id;
        const task=preview.getTask(id);
        if(task&&row.state!==task.state)save(row,task.state,{adjudication_id:id,
          subcategory:task.payload.adjudication?.subcategory,error:null});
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
      needs_evidence:countStates(evidenceWait),pending_gpt_preview:countStates(previewWait)+(counts.PENDING_AGENT_PREVIEW??0),
      pending_gpt_review:counts.PENDING_GPT_REVIEW??0,paused:counts.QWEN_PAUSED??0,failed:countStates(failures)};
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
        failures.has(row.state) || previewWait.has(row.state) || row.state==='EVIDENCE_PENDING' ||
        row.state==='NEEDS_MORE_EVIDENCE' && !row.data.review_id && !row.data.agent_decision);
      const online = [];
      for(const row of waiting) {
        if(signal?.aborted)break;
        const previous=row.data.preview_id && preview.getTask(row.data.preview_id);
        const evidence=cache.read(row.data.intro_hash??previous?.payload.transcript_hash??'');
        if(evidence?.status==='EVIDENCE_READY' && !evidence.truncated)queueAgentPreview(row,evidence);
        else if(canAcquire(row,'intro',1))online.push(row);
        else queueAgentPreview(row,null,row.data.error);
      }
      if(online.length && !signal?.aborted)await withMcp(async mcp=>{
        for(const row of online) {
          if(signal?.aborted)break;
          beginEvidence(row,'intro',1,'INTRO_EVIDENCE_PENDING');
          const evidence=await getEvidence(row.bvid,1,'intro',{mcp,cache});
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
  function importAgentPreview(runId, results, reviewer, {summarize=true}={}) {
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
  async function screen(runId, signal, recoverTopics=false) {
    if(agent)return screenAgent(runId,signal);
    return withRunLease(runId,async()=>{
      synchronize(runId);
      if(recoverTopics) {
        for(const row of rows(runId)) {
          if(row.state==='SKIPPED'&&row.data.intro_recovery) {
            const prior=preview.getTask(row.data.preview_id??'');
            if(prior?.payload.prompt_version&&prior.payload.prompt_version!==previewPromptVersion) {
              const introHash=prior.payload.transcript_hash;
              if(introHash&&!cache.read(introHash))continue;
              if(introHash)cache.pin(dependency(row,'intro'),introHash);
              save(row,'QWEN_PAUSED',{intro_hash:introHash,preview_id:null,error:null});
            }
            continue;
          }
          if(!previewWait.has(row.state)&&!evidenceWait.has(row.state))continue;
          const prior=row.data.preview_id&&preview.getTask(row.data.preview_id);
          if(row.state==='NEEDS_MORE_EVIDENCE'||
              ((previewWait.has(row.state)||row.state==='EVIDENCE_PENDING')&&
                prior?.payload.classification?.decision==='NEEDS_REVIEW')) {
            const metadataOnly=row.state==='EVIDENCE_PENDING';
            const introHash=row.data.intro_hash??prior?.payload.transcript_hash??null;
            const evidence=metadataOnly ? null : cache.read(introHash??'');
            if(!metadataOnly&&!evidence)continue;
            if(evidence)cache.pin(dependency(row,'intro'),introHash);
            save(row,'QWEN_PAUSED',{intro_recovery:'LEGACY_UNUSABLE_TEXT',intro_hash:evidence?.transcript_hash??null,
              preview_id:null,adjudication_id:null,error:null,evidence_failure:null});
          } else if(row.state==='INTRO_EVIDENCE_PENDING'&&!row.data.intro_recovery) {
            const failure=row.data.evidence_failure;
            if(failure?.media_error||!['EVIDENCE_EMPTY','EVIDENCE_GAP'].includes(failure?.code))continue;
            const empty=failure.code==='EVIDENCE_EMPTY';
            save(row,empty?'QWEN_PAUSED':'INTRO_EVIDENCE_PENDING',{
              intro_recovery:empty?'LEGACY_INTRO_EMPTY':'LEGACY_INTRO_GAP',error:null,evidence_failure:null,
            });
          }
        }
      }
      const classify=createPreviewClassifier({store:preview,fetchImpl,routing:{...loadPreviewRouting(),endpoint:localEndpoint()}});
      let paused = false;
      async function classifyRow(row,evidence) {
        const result=await classify({bvid:row.bvid,page:1,title:row.data.title,metadata:{author:row.data.author},
          evidence,legacyIntroReason:row.data.intro_recovery,runId},signal);
        applyPreview(row,result);
        if(result.state==='EVIDENCE_PENDING') {
          save(row,row.state,{intro_hash:null,preview_id:null,error:result.error_code??'INTRO_EVIDENCE_UNUSABLE',
            evidence_failure:{stage:'intro',page:1,attempts:evidenceAttempts,code:'INTRO_EVIDENCE_UNUSABLE',retryable:false}});
        }
        paused=['GPU_LEASE_BUSY','QWEN_CIRCUIT_OPEN','GPU_OOM'].includes(result.error_code);
      }
      const online=[];
      for(const row of rows(runId).filter(r=>introWork.has(r.state)&&(!recoverTopics||r.data.intro_recovery))){
        if(signal?.aborted||paused)break;
        const previous=row.data.preview_id&&preview.getTask(row.data.preview_id);
        const checkpoint=row.data.evidence_failure;
        const evidence=cache.read(row.data.intro_hash??previous?.payload.transcript_hash??'')??
          (checkpoint?.code==='INTERRUPTED'&&checkpoint.started_at!=null ?
            cache.findAcquiredSince(row.bvid,1,'intro',checkpoint.started_at) : null);
        if(evidence){
          cache.pin(dependency(row,'intro'),evidence.transcript_hash);
          save(row,'QWEN_PAUSED',{intro_hash:evidence.transcript_hash,error:null,evidence_failure:null});
          await classifyRow(row,evidence);
        }
        else if(row.state==='QWEN_PAUSED'&&row.data.intro_recovery&&!row.data.intro_hash)await classifyRow(row,null);
        else if(canAcquire(row,'intro',1))online.push(row);
      }
      if(online.length&&!paused&&!signal?.aborted)await withMcp(async mcp=>{
        for(const row of online){
          if(signal?.aborted||paused)break;
          beginEvidence(row,'intro',1,'INTRO_EVIDENCE_PENDING');
          const recoverGap=row.data.intro_recovery==='LEGACY_INTRO_GAP';
          const evidence=await getEvidence(row.bvid,1,'intro',{mcp,cache,introAsr:!recoverGap});
          if(recoverGap&&evidence.error_code==='SUBTITLE_UNAVAILABLE') {
            save(row,'QWEN_PAUSED',{intro_hash:null,error:null,evidence_failure:null});
            if(!signal?.aborted)await classifyRow(row,null);
            continue;
          }
          if(evidence.status!=='EVIDENCE_READY'){
            evidenceFailed(row,'INTRO_EVIDENCE_PENDING',evidence);
            if(['GPU_LEASE_BUSY','GPU_BUSY_WITH_OLLAMA','OLLAMA_GPU_STATUS_UNKNOWN'].includes(evidence.media_error))break;
            continue;
          }
          cache.pin(dependency(row,'intro'),evidence.transcript_hash);
          save(row,'QWEN_PAUSED',{intro_hash:evidence.transcript_hash,error:null,evidence_failure:null});
          if(!signal?.aborted)await classifyRow(row,evidence);
        }
      });
      return status(runId);
    });
  }
  async function retryInvalidPreview(runId,signal) {
    return withRunLease(runId,async()=>{
      synchronize(runId);
      const classify=createPreviewClassifier({store:preview,fetchImpl,routing:{...loadPreviewRouting(),endpoint:localEndpoint()}});
      for(const row of rows(runId).filter(r=>failures.has(r.state)&&r.data.error==='INVALID_OUTPUT')){
        if(signal?.aborted)break;
        const previous=preview.getTask(row.data.preview_id);
        if(!previous || previous.payload.prompt_version===previewPromptVersion)continue;
        const hash=previous.payload.transcript_hash;
        const evidence=cache.read(hash??'');
        if(!evidence&&(hash!==null||!row.data.intro_recovery))continue;
        const result=await classify({bvid:row.bvid,page:1,title:row.data.title,metadata:{author:row.data.author},
          evidence,legacyIntroReason:row.data.intro_recovery,runId},signal);
        if(result.state==='QWEN_PAUSED')break;
        if(!result.task_id || result.state==='EVIDENCE_PENDING')continue;
        applyPreview(row,result);
        cache.release(previous.task_id);
      }
      return status(runId);
    });
  }
  function enqueue(row,pages) {
    const task=full.enqueue({runId:row.run_id,bvid:row.bvid,title:row.data.title,subcategory:row.data.subcategory,pages,stats:row.data.stats,classification:agent?classification(row.run_id):null});
    save(row,task.state,{review_id:task.id,error:null,evidence_failure:null});
    cache.release(dependency(row,'full'));
  }
  function cachedFullPart(row,part) {
    const done=row.data.full_parts?.find(record=>record.page===part.page);
    const key=JSON.stringify([row.bvid,part.page,part.cid,part.duration,'full']);
    const saved=done&&cache.read(done.hash);
    const evidence=saved&&!heldFullEvidence(cache,saved)?saved:cache.find(key);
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
  async function prepare(runId,signal,recoveredTopicsOnly=false,recheckFull=false) {
    return withRunLease(runId,async()=>{
      synchronize(runId);
      const online=[];
      for(const row of rows(runId).filter(r=>fullWork.has(r.state)&&(!recoveredTopicsOnly||r.data.intro_recovery))){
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
          return verifiedFullPart(evidence,part,row.bvid)&&!heldFullEvidence(cache,evidence);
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
            save(row,'FULL_EVIDENCE_PENDING',{full_catalog:pages,stats:meta.value.stats??row.data.stats,error:null,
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
            beginEvidence(row,'full-page',part.page,'FULL_EVIDENCE_UNAVAILABLE');
            const evidence=await getEvidence(row.bvid,part.page,'full',{mcp,cache,knownPart:part,fullAsr:true,
              probeEmptyAsr:target&&original.code==='EVIDENCE_EMPTY',inspectPriorAsr});
            const checked={...part,hash:evidence.transcript_hash};
            const valid = verifiedFullPart(evidence,checked,row.bvid);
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
          if(['GPU_LEASE_BUSY','GPU_BUSY_WITH_OLLAMA','OLLAMA_GPU_STATUS_UNKNOWN'].includes(row.data.evidence_failure?.media_error))break;
        }
      });
      return status(runId);
    });
  }
  function evaluationPreview(runId) {
    const snapshot = classification(runId);
    if (!snapshot) throw new Error('UNKNOWN_AGENT_RUN');
    return {run_id:runId,taxonomy_hash:snapshot.hash,candidates:rows(runId).map(({bvid,state,data})=>({
      bvid,title:data.title,author:data.author,source:data.source,preview_source:data.intro_source,
      first_decision:data.agent_decision?.decision??null,subcategory:data.agent_decision?.subcategory??null,
      reason:data.agent_decision?.reason??null,state,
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
  return {seed,screen,previewWithJev,agentPreview,importAgentPreview,classification,setRunTaxonomy,evaluationPreview,recordFeedback,retryInvalidPreview,prepare,repairReviewEvidence,status,report,preview,full,cache,close(){db.close();preview.close();full.close();cache.close();}};
}

export async function main([action,runId,arg,extra,reason], {agent=false}={}) {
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
      case 'preview': {
        const limit=arg===undefined?Infinity:Number(arg);
        if(!agent || (arg!==undefined && (!/^\d+$/.test(arg)||!Number.isSafeInteger(limit)||limit<1))) {
          throw new Error('INVALID_JEV_PREVIEW_LIMIT');
        }
        return engine.previewWithJev(runId,ctrl.signal,limit);
      }
      case 'preview-queue': return engine.agentPreview(runId);
      case 'import-preview': return engine.importAgentPreview(runId,read(arg),extra);
      case 'doctor': if(agent)return {node:process.version,backend:'agent',preview_backend:'jev',
        jev_configured:!!process.env.TYPESAFE_API_KEY?.trim(),taxonomy:taxonomySnapshot(currentTaxonomy()).hash};
        return {node:process.version,backend:routing.codex.backend,previewEndpoint:localEndpoint()};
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
      case 'recover-preview-topics': return await engine.screen(runId,ctrl.signal,true);
      case 'retry-preview-invalid': return await engine.retryInvalidPreview(runId,ctrl.signal);
      case 'prepare':
      case 'prepare-full': return await engine.prepare(runId,ctrl.signal);
      case 'prepare-recovered-topics': return await engine.prepare(runId,ctrl.signal,true);
      case 'recheck-full-evidence': return await engine.prepare(runId,ctrl.signal,false,true);
      case 'resume': {
        const current=engine.status(runId);
        const updated=agent||current.candidates.some(x=>introWork.has(x.state))
          ? await engine.screen(runId,ctrl.signal):current;
        if(agent&&updated.counts.PENDING_AGENT_PREVIEW)await engine.previewWithJev(runId,ctrl.signal);
        return await engine.prepare(runId,ctrl.signal);
      }
      case 'review-batch': return packReviewBatch(engine.full,runId);
      case 'review-queue': return engine.full.list(runId).filter(x=>x.state==='PENDING_GPT_REVIEW'&&!engine.full.heldPages(x).length)
        .slice(0,routing.codex.routes.gpt_full_review.batch_size)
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
      case 'repair-review-evidence': return engine.repairReviewEvidence(runId,arg);
      case 'import-review': {
        const batch=read(arg);
        if(!Array.isArray(batch)||batch.length<1||batch.length>routing.codex.routes.gpt_full_review.batch_size||
          batch.some(x=>engine.full.get(x.task_id)?.run_id!==runId))throw new Error('INVALID_REVIEW_BATCH');
        return batch.map(x=>engine.full.import(x.task_id,x.result,extra));
      }
      case 'sample-skipped': {
        const plan=sampleSkippedPreview(engine.preview.screened(runId),{count:Number(arg),seed:extra});
        return {population:plan.population,ids:engine.preview.enqueueSkipAudit(plan.selected)};
      }
      case 'preview-adjudication-queue': {
        const old=engine.preview.adjudicationBatch(arg);
        const pending=old?.tasks??engine.preview.pending('gpt_preview_adjudication')
          .filter(x=>x.payload.run_id===runId&&x.state==='PENDING_GPT_PREVIEW_ADJUDICATION')
          .slice(0,routing.codex.routes.gpt_preview_adjudication.batch_size);
        if(pending.some(x=>x.payload.run_id!==runId))throw new Error('ADJUDICATION_RUN_MISMATCH');
        return pending.length?claimPreviewAdjudication(engine.preview,engine.cache,{batchId:arg,reviewer:extra,ids:pending.map(x=>x.task_id)}):[];
      }
      case 'import-preview-adjudication': {
        const output=read(arg);
        if(!engine.preview.adjudicationBatch(output.batch_id)?.tasks.every(x=>x.payload.run_id===runId))throw new Error('ADJUDICATION_RUN_MISMATCH');
        const result=importPreviewAdjudication(engine.preview,engine.cache,output);
        return {...result,run:engine.status(runId)};
      }
      case 'cleanup': return engine.cache.cleanup();
      case 'incident': return engine.preview.pending('gpt_qwen_diagnosis');
      case 'report': {
        const report=engine.report(runId);
        const dir=join(root,'runs',runId);
        mkdirSync(dir,{recursive:true});
        const {finished,filtered,unprocessed,needs_evidence,pending_gpt_preview,pending_gpt_review,paused,failed}=report.summary;
        const recommendations=['## 整片推荐','',
          ...(report.recommended.length ? report.recommended.flatMap(({bvid,title,output})=>{
            const url='https://www.bilibili.com/video/'+bvid+'/';
            return [
              '- ['+safe(title)+']('+url+') · '+output.score.base_score+'/10 + '+output.score.bonus_score+' · '+safe(output.result.whole_video_value),
              ...output.result.evidence.map(ref=>'  - [P'+ref.page+' '+ref.start+'–'+ref.end+' 秒]('+url+'?p='+ref.page+'&t='+Math.floor(ref.start)+') · '+safe(ref.quote)),
            ];
          }) : ['当前没有达到推荐条件的视频。']),
        ];
        const coverage=['## 本轮覆盖','',
          `- 已处理 ${finished}/${report.total}，其中已跳过或淘汰 ${filtered}`,
          `- 未开始 ${unprocessed}，待补证据 ${needs_evidence}，暂停 ${paused}，技术失败 ${failed}`,
          `- 待 ${agent?'Jev':'Agent'} 片头初筛 ${pending_gpt_preview}，待 Agent 全文精读 ${pending_gpt_review}`,'',
          ...(report.source_audit?[
            `- 发现 首页 ${report.source_audit.home?.received??'未知'}/${report.source_audit.home?.requested??'未知'}，关注 ${report.source_audit.following?.received??'未知'}/${report.source_audit.following?.requested??'未知'}`,
            ...(report.source_audit.error?['- 发现失败 '+safe(report.source_audit.error.code)]:[]),'']:[]),
          ...Object.entries(report.counts).map(([state,count])=>'- '+state+' '+count),
        ];
        const sections=agent ? [...recommendations,'',...coverage] : [...coverage,'',...recommendations];
        const markdown=[agent?'# ScrollLess':'# Video Scout V0.4','',report.outcome,'',...sections].join('\n')+'\n';
        writeFileSync(join(dir,'report.md'),markdown);
        writeFileSync(join(dir,'audit.json'),JSON.stringify(report,null,2)+'\n');
        return {file:join(dir,'report.md'),complete:report.complete,outcome:report.outcome,summary:report.summary,
          recommended:report.recommended.length};
      }
      default: throw new Error(agent?'UNKNOWN_AGENT_COMMAND':'UNKNOWN_V04_COMMAND');
    }
  }finally{process.removeListener('SIGINT',abort);engine.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  console.log(JSON.stringify(await main(process.argv.slice(2)),null,2));
}
