import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { openEvidenceCache } from './cache-v04.mjs';
import { withGpuLease } from './gpu-v04.mjs';
import { digest, dimensions, openReviewQueue, reviewSchema, routing, rubric, validateFullReview } from './review-queue-v04.mjs';

const read = path => JSON.parse(readFileSync(path,'utf8'));
function write(path,value) {
  mkdirSync(dirname(path),{recursive:true});
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
  renameSync(temp,path);
}

export function freezeExperiment(queue, runId, ids, output, cache, expected = 10) {
  if (ids.length !== expected || new Set(ids).size !== expected) throw new Error('EXPERIMENT_SAMPLE_SIZE');
  if (existsSync(output)) throw new Error('EXPERIMENT_ALREADY_FROZEN');
  const rows = ids.map(id => {
    const task = queue.get(id);
    if (task?.run_id !== runId || task.output) throw new Error('FREEZE_BEFORE_SCORING_REQUIRED');
    queue.material(task);
    return {id,bvid:task.bvid,title:task.input.title,parts:task.input.parts,subcategory:task.input.subcategory};
  });
  if (new Set(rows.map(row=>row.bvid)).size !== expected) throw new Error('DUPLICATE_EXPERIMENT_BV');
  const manifest = { runId, rows, model: routing.ollama.model, rubricHash: digest([rubric,reviewSchema]), selectedBeforeScores:true };
  manifest.hash = digest(manifest);
  for(const row of rows) for(const part of row.parts) cache.pin('ab-'+manifest.hash,part.hash);
  write(output,manifest);
  return manifest;
}

const cueId = (page,index) => `P${page}:${index+1}`;
const range = (line,id) => `${id} ${line.start}–${line.end} ${line.text}`;
function evidenceChunks(parts) {
  const chunks = [];
  for (const part of parts) {
    let rows = [], bytes = 0;
    for (const [index,cue] of part.segments.entries()) {
      const line = range(cue,cueId(part.page,index));
      const size = Buffer.byteLength(line) + 1;
      if (size > 7000) throw new Error('AB_CUE_OVER_BUDGET');
      if (bytes + size > 7000) {
        chunks.push({page:part.page,start:rows[0].cue.start,end:rows.at(-1).cue.end,text:rows.map(x=>x.line).join('\n')});
        rows = []; bytes = 0;
      }
      rows.push({cue,line}); bytes += size;
    }
    if (rows.length) chunks.push({page:part.page,start:rows[0].cue.start,end:rows.at(-1).cue.end,text:rows.map(x=>x.line).join('\n')});
  }
  return chunks;
}

const refSchema = {type:'string',pattern:'^P[0-9]+:[0-9]+$'};
const sectionSchema = {type:'object',required:['notes','refs'],additionalProperties:false,properties:{
  notes:{type:'string',maxLength:420},refs:{type:'array',minItems:1,maxItems:4,items:refSchema},
}};
async function callOllama(system, input, format, logs, fetchImpl) {
  const {model,ab_full: cfg} = routing.ollama;
  const endpoint = process.env.VIDEO_SCOUT_AB_OLLAMA_ENDPOINT ?? routing.ollama.endpoint;
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/api\/chat$/.test(endpoint)) throw new Error('LOCAL_OLLAMA_REQUIRED');
  const started = performance.now();
  const log = { input_bytes:Buffer.byteLength(input), ctx:cfg.num_ctx, predict:cfg.num_predict };
  try {
    const res = await fetchImpl(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),
      headers:{'Content-Type':'application/json'},body:JSON.stringify({model,format,think:false,stream:false,keep_alive:0,
        options:{num_ctx:cfg.num_ctx,num_predict:cfg.num_predict,temperature:0},
        messages:[{role:'system',content:system},{role:'user',content:input}]})});
    log.http = res.status;
    if (!res.ok) { await res.body?.cancel(); throw new Error('OLLAMA_HTTP_FAILURE'); }
    const out = await res.json();
    Object.assign(log,{prompt:out.prompt_eval_count,output:out.eval_count,stop:out.done_reason,thinking:!!out.message?.thinking,
      native_error:typeof out.error==='string'});
    if (out.done_reason !== 'stop' || log.thinking || /<\/?think>/i.test(out.message?.content ?? '') ||
        !Number.isSafeInteger(log.prompt) || !Number.isSafeInteger(log.output) ||
        log.prompt + cfg.num_predict > cfg.num_ctx) throw new Error('AB_NATIVE_BUDGET_FAILURE');
    return JSON.parse(out.message.content);
  } catch (error) {
    log.error = error instanceof SyntaxError ? 'INVALID_JSON' : error.name === 'TimeoutError' ? 'TIMEOUT' :
      /^(OLLAMA_HTTP_FAILURE|AB_NATIVE_BUDGET_FAILURE)$/.test(error.message) ? error.message : 'OLLAMA_TRANSPORT';
    throw new Error(log.error);
  } finally { log.ms = Math.round(performance.now()-started); logs.push(log); }
}

export async function qwenFull(task, parts, fetchImpl=globalThis.fetch) {
  const logs=[], covered=[];
  const prompt = rubric + '\n数组顺序为 '+dimensions.join(', ')+'。每条理由建议不超过 25 字。用 evidence.first / evidence.second 分别引用前半和后半的真实字幕行 ID，Node 会写入逐字引文。';
  const context = {title:task.input.title,subcategory:task.input.subcategory,covered_parts:parts.map(part=>part.transcript_hash)};
  const refs = new Map(parts.flatMap(part=>part.segments.map((cue,index)=>[cueId(part.page,index),{page:part.page,...cue}])));
  try {
    return await withGpuLease(async () => {
      const chunks = evidenceChunks(parts);
      let input = JSON.stringify({...context,transcript:chunks});
      let observedRefs = null;
      if (Buffer.byteLength(input) > 11000) {
        const notes=[];
        for(const chunk of chunks) {
          const part = await callOllama('完整阅读本段，记录关键信息和相关行的 ID。',JSON.stringify(chunk),sectionSchema,logs,fetchImpl);
          if (!part.notes || !part.refs?.length || part.refs.some(id=>!chunk.text.split('\n').some(line=>line.startsWith(id+' ')))) {
            throw new Error('AB_SECTION_INVALID');
          }
          covered.push([chunk.page,chunk.start,chunk.end]);
          notes.push({...part,coverage:covered.at(-1)});
        }
        input=JSON.stringify({...context,notes});
        observedRefs=new Set(notes.flatMap(note=>note.refs));
        if (Buffer.byteLength(input)>11000) throw new Error('AB_SUMMARY_OVER_BUDGET');
      }
      const simplified={...reviewSchema,required:reviewSchema.required.filter(k=>k!=='covered_parts'),
        properties:{...Object.fromEntries(Object.entries(reviewSchema.properties).filter(([k])=>k!=='covered_parts')),
          reasons:{...reviewSchema.properties.reasons,items:{type:'string',minLength:1,maxLength:48}},
          evidence:{type:'object',additionalProperties:false,required:['first','second'],properties:{}}}};
      const usable=[...refs].filter(([id,cue])=>(!observedRefs||observedRefs.has(id))&&
        cue.end>cue.start&&cue.end-cue.start<=45&&cue.text.trim().length>=3);
      const middle=Math.floor(usable.length/2);
      if(middle===0)throw new Error('AB_REFERENCE_UNAVAILABLE');
      simplified.properties.evidence.properties.first={enum:usable.slice(0,middle).map(([id])=>id)};
      simplified.properties.evidence.properties.second={enum:usable.slice(middle).map(([id])=>id)};
      for(let attempt=0;attempt<=routing.ollama.max_technical_retries;attempt++){
        try {
          const value=await callOllama(prompt+(attempt?'\n检查每条 evidence 是否是不同的实际行 ID。':''),input,simplified,logs,fetchImpl);
          const evidenceIds=[value.evidence?.first,value.evidence?.second];
          if(!simplified.properties.evidence.properties.first.enum.includes(evidenceIds[0])||
             !simplified.properties.evidence.properties.second.enum.includes(evidenceIds[1])) throw new Error('AB_REFERENCE_UNAVAILABLE');
          value.evidence=evidenceIds.map(id=>{
            const {page,start,end,text}=refs.get(id);
            return {page,start,end,quote:text.trim().slice(0,80)};
          });
          value.covered_parts=context.covered_parts;
          validateFullReview(value,parts);
          return {status:'VALID',result:value,logs,coverage:chunks.map(c=>[c.page,c.start,c.end])};
        } catch(error) {
          if (attempt === routing.ollama.max_technical_retries || error.message==='AB_NATIVE_BUDGET_FAILURE') throw error;
        }
      }
    });
  } catch(error) { return {status:'INCOMPLETE',error:error.message,logs,coverage:covered}; }
}

export function compareExperiment(manifest, queue, qwen) {
  return manifest.rows.map(row=>{
    const task = queue.get(row.id);
    if (digest(task.input.parts) !== digest(row.parts)) throw new Error('AB_EVIDENCE_CHANGED');
    const a=qwen[row.id], b=task.output?.result;
    const sum = x => x?.reduce((s,n)=>s+n,0) ?? null;
    const aScore=a?.result?.scores, bScore=b?.scores;
    const diff=aScore&&bScore ? aScore.map((n,i)=>n-bScore[i]) : null;
    return {bvid:row.bvid,title:row.title,qwen:aScore??null,gpt:bScore??null,delta:diff,qwenTotal:sum(aScore),gptTotal:sum(bScore),
      threshold_flip:diff===null?null:(sum(aScore)>=8)!==(sum(bScore)>=8),qwenBlocker:a?.result?.blocker??null,gptBlocker:b?.blocker??null,
      evidenceStatus:diff?'BOTH_MACHINE_VALID':'INCOMPLETE',human:'PENDING',qwenError:a?.error??null,
      qwenCalls:a?.logs??[],gptTokens:null,gptTimeMs:null};
  });
}

async function main([cmd,manifestPath,runOrIds,...ids]) {
  if(!manifestPath) throw new Error('AB_MANIFEST_PATH_REQUIRED');
  const queue=openReviewQueue(), cache=openEvidenceCache();
  const resultPath=join(dirname(manifestPath),basename(manifestPath,'.json')+'-qwen.json');
  try {
    if(cmd==='prepare') return freezeExperiment(queue,runOrIds,ids,manifestPath,cache);
    const manifest=read(manifestPath);
    const {hash,...frozen}=manifest;
    if(hash!==digest(frozen)||manifest.rubricHash!==digest([rubric,reviewSchema]))throw new Error('AB_MANIFEST_CHANGED');
    if(cmd==='queue-gpt') return manifest.rows.map(row=>queue.packet(row.id));
    const attempts=existsSync(resultPath)?read(resultPath):{};
    if(cmd==='run-qwen'||cmd==='retry-incomplete') {
      for(const row of manifest.rows) {
        const previous=attempts[row.id];
        if(previous&&(cmd!=='retry-incomplete'||previous.status==='VALID'||previous.previous?.previous))continue;
        const task=queue.get(row.id);
        if(digest(task.input.parts)!==digest(row.parts)) throw new Error('AB_EVIDENCE_CHANGED');
        attempts[row.id]=await qwenFull(task,queue.material(task));
        if(previous)attempts[row.id].previous=previous;
        write(resultPath,attempts);
        console.error(JSON.stringify({bvid:row.bvid,status:attempts[row.id].status}));
      }
      return {count:Object.keys(attempts).length};
    }
    if(cmd==='compare'||cmd==='report') {
      const comparison=compareExperiment(manifest,queue,attempts);
      if(comparison.every(row=>row.evidenceStatus==='BOTH_MACHINE_VALID')) cache.release('ab-'+manifest.hash);
      return comparison;
    }
    throw new Error('UNKNOWN_AB_COMMAND');
  } finally {queue.close();cache.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await main(process.argv.slice(2)),null,2));
}
