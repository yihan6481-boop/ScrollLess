import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const decisions = new Set(['PASS_V2','SKIPPED']);
export function measureEvaluation(run, labels, usage) {
  const byId = new Map(labels.map(row=>[row.bvid,row.expected]));
  const candidates = run.candidates;
  if(byId.size!==labels.length || labels.length!==candidates.length ||
     candidates.some(row=>!byId.has(row.bvid)) ||
     labels.some(row=>!decisions.has(row.expected)&&row.expected!=='UNKNOWN')) {
    throw new Error('EVALUATION_REQUIRES_ONE_LABEL_PER_CANDIDATE');
  }
  const counts={matched:0,included:0,expected_pass:0,false_negative:0,unknown:0,undecided:0,false_positive:0};
  for(const row of candidates) {
    const expected = byId.get(row.bvid);
    if(expected==='UNKNOWN') {counts.unknown++;continue;}
    counts.included++;
    if(row.first_decision===expected)counts.matched++;
    if(expected==='PASS_V2')counts.expected_pass++;
    if(!decisions.has(row.first_decision))counts.undecided++;
    else if(expected==='PASS_V2'&&row.first_decision==='SKIPPED')counts.false_negative++;
    else if(expected==='SKIPPED'&&row.first_decision==='PASS_V2')counts.false_positive++;
  }
  return {run_id:run.run_id,taxonomy_hash:run.taxonomy_hash,candidates:candidates.length,
    selected_for_full:candidates.filter(row=>row.first_decision==='PASS_V2').length,...counts,
    accuracy:counts.included?counts.matched/counts.included:null,
    false_negative_rate:counts.expected_pass?counts.false_negative/counts.expected_pass:null,usage};
}

export function summarizeCodexUsage(jsonl) {
  const usage={turns:0,input_tokens:0,cached_input_tokens:0,output_tokens:0};
  for(const line of jsonl.split(/\r?\n/)) {
    if(!line.trim())continue;
    const event=JSON.parse(line);
    if(event.type!=='turn.completed')continue;
    for(const name of ['input_tokens','cached_input_tokens','output_tokens']) {
      const value=event.usage?.[name]??(name==='cached_input_tokens'?0:undefined);
      if(!Number.isSafeInteger(value)||value<0)throw new Error('CODEX_USAGE_UNAVAILABLE');
      usage[name]+=value;
    }
    usage.turns++;
  }
  if(!usage.turns)throw new Error('CODEX_USAGE_UNAVAILABLE');
  return usage;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [runFile,labelsFile,previewFile,reviewFile,checkFile]=process.argv.slice(2);
  const read=path=>readFileSync(path,'utf8').replace(/^\ufeff/,'');
  const log=path=>path && path!=='-' ? summarizeCodexUsage(read(path)) : null;
  console.log(JSON.stringify(measureEvaluation(JSON.parse(read(runFile)),JSON.parse(read(labelsFile)),
    {preview:log(previewFile),full_review:log(reviewFile),post_check:log(checkFile)}),null,2));
}
