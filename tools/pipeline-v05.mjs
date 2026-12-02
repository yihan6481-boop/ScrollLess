import { main } from './pipeline-v04.mjs';
import { cpuAsrReady, gpuAsrReady } from './media-v04.mjs';
import { gpuAsrSelected } from './gpu-v04.mjs';
import { withBilibiliMcp } from './mcp-stdio-v04.mjs';
import { selfCheck } from './self-check-v05.mjs';
import { interestsCommand } from './interests-v05.mjs';

const args = process.argv.slice(2);
const supported = new Set(['doctor','self-check','discover','status','screen','resume','interests','taxonomy','preview','recheck-preview','repair-preview-evidence','preview-queue',
  'import-preview','prepare','recheck-full-evidence','review-batch','review-queue','read-review','read-review-part','save-review-parts','hold-review-part',
  'repair-review-evidence','reopen-review','import-review','report','feedback','cleanup','evaluation-preview']);

try {
  if (!supported.has(args[0])) throw new Error('UNKNOWN_COMMAND: 见 README.md');
  let result;
  if (args[0] === 'self-check') result = await selfCheck();
  else if (args[0] === 'interests') {
    result = args[1] === 'run'
      ? await main(['run-interests',args[2],args[3]],{agent:true})
      : await interestsCommand(args[1],args[2]);
  } else if (args[0] === 'doctor') {
    result = await main(['doctor','setup'],{agent:true});
    result.asr_device = gpuAsrSelected() ? 'gpu' : 'cpu';
    result.cpu_asr = await cpuAsrReady();
    if (gpuAsrSelected()) result.gpu_asr = await gpuAsrReady();
    result.bilibili_mcp = await withBilibiliMcp(mcp =>
      mcp.tools.has('get_video_metadata') && mcp.tools.has('get_video_transcript')).catch(()=>false);
  } else result = await main(args,{agent:true});
  console.log(JSON.stringify(result,null,args[0]==='review-batch'?0:2));
  if (args[0]==='doctor' && (!result.cpu_asr || !result.bilibili_mcp || (gpuAsrSelected() && !result.gpu_asr))) process.exitCode=1;
} catch (error) {
  console.error(error.message);
  process.exitCode=1;
}
