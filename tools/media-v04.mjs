import { execFile } from 'node:child_process';
import { access, mkdtemp, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gpuAsrSelected } from './gpu-v04.mjs';
import { localFfmpeg, prefixEnd } from './media-prefix.mjs';

const exec = promisify(execFile);
const headers = { Referer: 'https://www.bilibili.com/', 'User-Agent': 'Mozilla/5.0' };
const fail = code => Object.assign(new Error(code), { diagnostic: code });
const localScript = name => fileURLToPath(new URL(name, import.meta.url));

async function boundedBody(response, maxBytes) {
  const blocks = [];
  let size = 0;
  for await (const block of response.body) {
    size += block.length;
    if (size > maxBytes) throw fail('MEDIA_BYTE_BUDGET');
    blocks.push(block);
  }
  return Buffer.concat(blocks, size);
}

async function getTrack({ bvid, cid }, kind, signal) {
  const url = new URL('https://api.bilibili.com/x/player/playurl');
  url.search = new URLSearchParams({ bvid, cid, fnval: 16, fnver: 0, qn: 32 });
  const response = await fetch(url, { headers, signal, redirect: 'manual' });
  if (!response.ok) {
    await response.body?.cancel();
    throw fail(`PLAYBACK_HTTP_${response.status}`);
  }
  const result = JSON.parse(await boundedBody(response, 1024 * 1024));
  if (result.code !== 0) throw fail(`PLAYBACK_API_${Number.isSafeInteger(result.code) ? result.code : 'ERROR'}`);
  if (result.data?.is_preview || result.data?.isPreview) throw fail('PLAYBACK_PREVIEW');
  const tracks = result.data?.dash?.[kind];
  if (!Array.isArray(tracks)) throw fail('MEDIA_NONSTANDARD_TRACK');
  const codec = kind === 'audio' ? /^mp4a/i : /^avc1/i;
  const compatible = tracks.filter(track => codec.test(track.codecs ?? '') &&
    (track.mimeType ?? track.mime_type) === `${kind}/mp4` && Number.isFinite(track.bandwidth));
  if (!compatible.length) throw fail('MEDIA_NONSTANDARD_TRACK');
  for (const track of compatible.sort((a, b) => a.bandwidth - b.bandwidth)) {
    const backups = track.backupUrl ?? track.backup_url;
    const options = [track.baseUrl ?? track.base_url, ...(Array.isArray(backups) ? backups.slice(0, 2) : [])];
    const mediaUrl = options.map(option => URL.parse(option)).find(option => option?.protocol === 'https:' &&
      !option.username && !option.password && !option.port && /\.(?:bilivideo\.com|bilivideo\.cn)$/i.test(option.hostname));
    if (!mediaUrl) continue;
    const base = track.SegmentBase ?? track.segment_base;
    const index = /^(\d{1,5})-(\d{1,5})$/.exec(base?.indexRange ?? base?.index_range ?? '');
    if (!index || +index[1] > +index[2]) throw fail('MEDIA_NONSTANDARD_INDEX');
    return { mediaUrl, first: +index[1], last: +index[2] };
  }
  throw fail('MEDIA_UNSUPPORTED_HOST');
}

async function mediaRange(url, first, last, signal) {
  const response = await fetch(url, {
    headers: { ...headers, Range: `bytes=${first}-${last}` }, signal, redirect: 'manual',
  });
  const range = /^bytes (\d+)-(\d+)\/\d+$/.exec(response.headers.get('content-range') ?? '');
  if (response.status !== 206 || !range || +range[1] !== first || +range[2] !== last) {
    await response.body?.cancel();
    throw fail(`MEDIA_RANGE_REFUSED_${response.status}`);
  }
  const bytes = await boundedBody(response, last - first + 1);
  if (bytes.length !== last - first + 1) throw fail('MEDIA_RANGE_INCOMPLETE');
  return bytes;
}

export async function withIntroMedia(identity, kind, processMedia) {
  if (!/^BV[A-Za-z0-9]{10}$/.test(identity.bvid) || !Number.isSafeInteger(identity.cid) ||
      identity.cid < 1 || !['audio', 'video'].includes(kind)) throw fail('MEDIA_IDENTITY_INVALID');
  const signal = AbortSignal.timeout(20_000);
  const track = await getTrack(identity, kind, signal);
  const header = await mediaRange(track.mediaUrl, 0, track.last, signal);
  const end = prefixEnd(header.subarray(track.first), track.last);
  const body = end > track.last ? await mediaRange(track.mediaUrl, track.last + 1, end, signal) : Buffer.alloc(0);
  const dir = await mkdtemp(join(tmpdir(), 'scrollless-media-'));
  try {
    const input = join(dir, 'intro.mp4');
    await writeFile(input, Buffer.concat([header, body]), { flag: 'wx', mode: 0o600 });
    return await processMedia({ input, dir, bytes: header.length + body.length });
  } finally {
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  }
}

const runtime = localScript('../.video-scout/runtime/');

export async function cpuAsrReady() {
  return Promise.all(['asr/Scripts/python.exe','model/model.bin'].map(file =>
    access(join(runtime,file)).then(()=>true,()=>false))).then(files=>files.every(Boolean));
}

const gpuInstall = join(homedir(), '.bilibili-mcp', 'asr');

export async function gpuAsrReady() {
  return Promise.all([join('venv','Scripts','python.exe'), join('models','model.bin')].map(file =>
    access(join(gpuInstall, file)).then(()=>true,()=>false))).then(files=>files.every(Boolean));
}

async function transcribeAudio({input,dir,bytes}, duration, {probeEmptyAsr = false} = {}) {
    const cpu = !gpuAsrSelected();
    if (cpu && !await cpuAsrReady()) throw fail('CPU_ASR_REQUIRES_SETUP');
    if (!cpu && !await gpuAsrReady()) throw fail('GPU_ASR_REQUIRES_SETUP');
    const wav = cpu ? input : join(dir, 'speech.wav');
    if (!cpu) await exec(await localFfmpeg(), ['-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file',
      '-i', input, '-map', '0:a:0', '-t', String(duration), '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav],
    { timeout: 20_000, windowsHide: true });
    const install = join(homedir(), '.bilibili-mcp');
    const python = cpu ? join(runtime,'asr','Scripts','python.exe') : join(install, 'asr', 'venv', 'Scripts', 'python.exe');
    const model = cpu ? join(runtime,'model') : join(install, 'asr', 'models');
    const libs = ['cublas', 'cuda_runtime', 'cudnn'].map(name => join(install, 'gpu-libs', 'nvidia', name, 'bin'));
    const started = performance.now();
    const { stdout } = await exec(python, [localScript('./asr-local-v04.py'), model, wav, String(duration), ...(probeEmptyAsr ? ['probe-empty'] : [])], {
      env: { ...process.env, PATH: cpu ? process.env.PATH : [...libs, process.env.PATH].join(delimiter), HF_HUB_OFFLINE: '1' },
      timeout: duration===20 ? 120_000 : cpu ? 900_000 : 480_000,
      windowsHide: true,
    });
    return { ...JSON.parse(stdout), bytes, elapsed_ms: Math.round(performance.now() - started) };
}

export async function transcribeIntro(identity, withGpu) {
  return withGpu(() => withIntroMedia(identity, 'audio', media => transcribeAudio(media, 20)));
}

export function transcribeFull(identity, withGpu, options) {
  return withGpu(() => transcribeFullAudio(identity, options));
}

async function transcribeFullAudio(identity, options) {
  if (!/^BV[A-Za-z0-9]{10}$/.test(identity.bvid) || !Number.isSafeInteger(identity.cid) || identity.cid<1 ||
      !Number.isFinite(identity.duration) || identity.duration<=0 || identity.duration>1800) throw fail('FULL_ASR_MEDIA_BUDGET');
  const signal=AbortSignal.timeout(90_000);
  const {mediaUrl}=await getTrack(identity,'audio',signal);
  const response=await fetch(mediaUrl,{headers,signal,redirect:'manual'});
  if(response.status!==200){await response.body?.cancel();throw fail(`MEDIA_HTTP_${response.status}`);}
  const bytes=await boundedBody(response,32*1024*1024);
  const dir=await mkdtemp(join(tmpdir(),'scrollless-asr-full-'));
  try{
    const input=join(dir,'audio.mp4');
    await writeFile(input,bytes,{flag:'wx',mode:0o600});
    const limit = Math.ceil(identity.duration) + 2;
    const result=await transcribeAudio({input,dir,bytes:bytes.length},limit,options);
    if (result.duration >= limit || Math.abs(result.duration - identity.duration) > 2)
      throw fail('FULL_AUDIO_DURATION_MISMATCH');
    return result;
  }finally{
    for(const name of await readdir(dir))await unlink(join(dir,name));
    await rmdir(dir);
  }
}

export async function readIntroFrames(identity) {
  return withIntroMedia(identity, 'video', async ({ input, dir, bytes }) => {
    await exec(await localFfmpeg(), ['-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file',
      '-hwaccel', 'none', '-i', input, '-t', '20', '-an', '-vf',
      'fps=1,scale=960:-2,crop=iw:trunc(ih*0.32/2)*2:0:trunc(ih*0.68/2)*2',
      '-frames:v', '20', '-start_number', '0', join(dir, 'frame-%02d.png')],
    { timeout: 20_000, windowsHide: true });
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await exec(powershell, ['-NoProfile', '-File', localScript('./windows-ocr.ps1'), '-Directory', dir],
      { timeout: 30_000, windowsHide: true });
    return { frames: JSON.parse(stdout), bytes };
  });
}
