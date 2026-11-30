import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPipeline} from './pipeline-v04.mjs';

export async function selfCheck() {
  const dir = mkdtempSync(join(tmpdir(),'video-scout-check-'));
  const bvid = 'BV1qVxi68EtY';
  const engine = openPipeline(join(dir,'evidence.sqlite'),join(dir,'history.sqlite'),{
    agent:true,withMcp:async work=>work({call: async()=>({ok:false,code:'FIXTURE_NO_EVIDENCE'})}),
  });
  try {
    const run = 'sample';
    engine.seed(run,[{bvid,title:'离线验收示例',author:'示例作者',source:'home_feed'}]);
    await engine.screen(run);
    const [task] = engine.agentPreview(run).tasks;
    const path = join(dir,'result.json');
    writeFileSync(path,JSON.stringify([{task_id:task.task_id,decision:'SKIPPED',subcategory:null,reason:'固定测试样例'}]));
    engine.importAgentPreview(run,JSON.parse(readFileSync(path,'utf8')),'self-check');
    assert.equal(engine.report(run).counts.SKIPPED,1);
    return {ok:true,task_read:true,result_written_and_validated:true,report_generated:true};
  } finally {
    engine.close();
    rmSync(dir,{recursive:true,force:true});
  }
}
