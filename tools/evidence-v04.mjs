import { evidenceHash } from './cache-v04.mjs';
import { fileURLToPath } from 'node:url';
import { gpuAsrSelected, withGpuLease } from './gpu-v04.mjs';
import { readIntroFrames, transcribeFull, transcribeIntro } from './media-v04.mjs';

const cuePattern = /^\[(\d{2,}:[0-5]\d:[0-5]\d(?:\.\d+)?) --> (\d{2,}:[0-5]\d:[0-5]\d(?:\.\d+)?)\]\s*(.+)$/;
const seconds = timestamp => timestamp.split(':').reduce((total, field) => total * 60 + Number(field), 0);

function pending(identity, code, detail = {}) {
  return { ...identity, status: 'EVIDENCE_PENDING', source: null, segments: [], covered_intervals: [],
    transcript_hash: null, truncated: false, ...detail, error_code: code };
}

function coverage(segments, duration) {
  const intervals = [];
  const gaps = [];
  let end = 0;
  for (const cue of segments) {
    if (cue.start > end) {
      // MCP formats subtitle timestamps to whole seconds.
      if (cue.start - end > 1) gaps.push([end, cue.start]);
      intervals.push([cue.start, cue.end]);
    } else if (intervals.length) {
      intervals.at(-1)[1] = Math.max(intervals.at(-1)[1], cue.end);
    } else {
      intervals.push([cue.start, cue.end]);
    }
    end = Math.max(end, cue.end);
  }
  if (duration - end > 1) gaps.push([end, duration]);
  return { covered_intervals: intervals, gaps };
}

function validated(identity, source, language, input) {
  const duration = identity.scope === 'intro' ? Math.min(20, identity.duration) : identity.duration;
  if (!Array.isArray(input) || input.some(cue => typeof cue?.text !== 'string') ||
      typeof language !== 'string' || !language) return pending(identity, 'EVIDENCE_FORMAT_UNSUPPORTED');
  const timestampIssues = [];
  const timestampRepairs = [];
  for (const [index, cue] of input.entries()) {
    const {start, end, text} = cue;
    const detail = {cue: index + 1, start, end, duration: identity.duration,
      end_offset_seconds: Number.isFinite(end) ? end - identity.duration : null,
      excerpt: text.trim().slice(0, 35)};
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start ||
        start >= identity.duration || end > identity.duration + 1) timestampIssues.push(detail);
    else if (end > identity.duration) timestampRepairs.push({...detail, repaired_end: identity.duration});
  }
  if (timestampIssues.length) return pending(identity, 'EVIDENCE_INVALID_TIMESTAMPS', {
    source, timestamp_issues: timestampIssues.slice(0, 5), invalid_cue_count: timestampIssues.length,
  });
  const unique = new Map();
  for (const cue of input) {
    const text = cue.text.trim();
    if (!text || cue.start >= duration) continue;
    const part = { start: cue.start, end: Math.min(cue.end, duration), text };
    unique.set(JSON.stringify(part), part);
  }
  const segments = [...unique.values()].sort((a, b) => a.start - b.start || a.end - b.end);
  if (!segments.length && identity.scope === 'full') return pending(identity, 'EVIDENCE_EMPTY', {source});
  const timeline = coverage(segments, duration);
  const detail = { source, language, segments, ...timeline,
    ...(timestampRepairs.length ? {timestamp_repairs: timestampRepairs.slice(0, 5), repaired_cue_count: timestampRepairs.length} : {}) };
  const evidence = { ...identity, ...detail, status: 'EVIDENCE_READY', error_code: null, truncated: false };
  return { ...evidence, transcript_hash: evidenceHash(evidence) };
}

export function normalizeLocalTranscript(identity, result) {
  return validated(identity, 'asr', result.language, result.segments);
}

// Only compare overlapping speech from an independent local audio transcription.
// Missing speech, subtitle translations and the video title are not identity signals.
export function introAudioDisagrees(evidence, audio) {
  const language = value => /^(?:ai-)?(zh|en|ja|ko)(?:-|$)/.exec(value ?? '')?.[1];
  const grams = (text, english) => {
    const normalized = text.normalize('NFKC').toLowerCase();
    const units = english ? normalized.match(/[a-z0-9]+/g) ?? [] : [...normalized.replace(/[^\p{L}\p{N}]/gu,'')];
    const size = english ? 2 : 3;
    return new Set(units.slice(0, -(size - 1)).map((_, i) => units.slice(i,i+size).join(' ')));
  };
  if (evidence?.scope !== 'full' || evidence.source === 'asr' || audio?.source !== 'asr' ||
      audio.scope !== 'intro' || audio.status !== 'EVIDENCE_READY' ||
      audio.bvid !== evidence.bvid || audio.page !== evidence.page || audio.cid !== evidence.cid ||
      audio.duration !== evidence.duration || !language(audio.language) ||
      language(audio.language) !== language(evidence.language)) return false;
  const intro = audio.segments.filter(x => x.end > x.start && x.start < 20);
  const overlapping = evidence.segments.filter(c => c.start < 20 &&
    intro.some(a => c.end > a.start && c.start < a.end));
  if (overlapping.length < 3 || intro.length < 3) return false;
  const english = language(audio.language) === 'en';
  const a = grams(intro.map(x => x.text).join(' '),english);
  const b = grams(overlapping.map(x => x.text).join(' '),english);
  const smaller = Math.min(a.size, b.size);
  return smaller >= (english ? 16 : 30) && [...a].filter(x => b.has(x)).length / smaller < 0.08;
}

export function heldFullEvidence(cache, evidence) {
  if (!cache || evidence?.scope !== 'full') return null;
  if (evidence.source === 'asr') return cache.identityHold(evidence.transcript_hash);
  const key = JSON.stringify([evidence.bvid, evidence.page, evidence.cid, evidence.duration, 'intro']);
  return cache.identityHold(evidence.transcript_hash) ??
    (introAudioDisagrees(evidence, cache.find(key,Date.now(),'asr')) ? 'INDEPENDENT_INTRO_AUDIO_DISAGREES' : null);
}

export function normalizePlatformTranscript(identity, response) {
  if (!response.ok) return pending(identity, response.code ?? 'MCP_EVIDENCE_REQUEST_FAILED');
  const data = response.value;
  if (data?.bvid !== identity.bvid || data?.page !== identity.page ||
      (data.cid !== undefined && data.cid !== identity.cid)) return pending(identity, 'SUBTITLE_IDENTITY_MISMATCH');
  if (data.truncated === true) return pending(identity, 'SUBTITLE_TRUNCATED', { truncated: true });
  if (!['ai_subtitle', 'manual_subtitle', 'subtitle'].includes(data.data_source) ||
      typeof data.language !== 'string' || !data.language || typeof data.transcript !== 'string') {
    return pending(identity, 'SUBTITLE_FORMAT_UNSUPPORTED');
  }
  const cues = [];
  for (const line of data.transcript.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = cuePattern.exec(line);
    if (!match) return pending(identity, 'SUBTITLE_FORMAT_UNSUPPORTED');
    cues.push({ start: seconds(match[1]), end: seconds(match[2]), text: match[3] });
  }
  return validated(identity, data.data_source, data.language, cues);
}

async function callEvidenceTool(mcp, name, args) {
  try {
    return await mcp.call(name, args);
  } catch {
    return { ok: false, code: 'MCP_EVIDENCE_REQUEST_FAILED' };
  }
}

export async function getEvidence(bvid, page = 1, scope = 'intro', {
  mcp, cache, knownPart, platformMismatch = false, introAsr = true, fullAsr = false, ocr = false,
  probeEmptyAsr = false, inspectPriorAsr = false, refresh = false,
} = {}) {
  if (!/^BV[A-Za-z0-9]{10}$/.test(bvid) || !Number.isSafeInteger(page) || page < 1 ||
      !['intro', 'full'].includes(scope)) throw new Error('INVALID_EVIDENCE_REQUEST');
  const metadata = knownPart ? null : await callEvidenceTool(mcp, 'get_video_metadata', { bvid_or_url: bvid, page });
  const part = knownPart ?? (Array.isArray(metadata?.value?.pages) ?
    metadata.value.pages.find(p => p?.page === page) : null);
  const identity = { bvid, page, scope, cid: part?.cid, duration: part?.duration };
  if ((!knownPart && (!metadata.ok || metadata.value?.bvid !== bvid)) ||
      part?.page !== page || !Number.isSafeInteger(part?.cid) ||
      !(part.cid > 0) || !Number.isFinite(part.duration) || !(part.duration > 0)) {
    return pending(identity, metadata?.code ?? 'EVIDENCE_METADATA_UNAVAILABLE');
  }
  const key = JSON.stringify([bvid, page, part.cid, part.duration, scope]);
  const hit = cache?.find(key,Date.now(),platformMismatch?'asr':null);
  const held = heldFullEvidence(cache,hit);
  if (held) cache.holdIdentity(hit.transcript_hash,held);
  if (hit && !refresh && !probeEmptyAsr && !inspectPriorAsr && !held)
    return { ...hit, cache_hit: true };
  const save = evidence => cache?.save(key, evidence) ?? evidence;
  const response = platformMismatch ? { ok: false, code: 'SUBTITLE_SEMANTIC_MISMATCH' } :
    await callEvidenceTool(mcp, 'get_video_transcript', {
      bvid_or_url: bvid, page, include_timestamps: true, fallback_to_asr: false,
      fallback_to_description: false,
      ...(scope === 'intro' ? { start_seconds: 0, end_seconds: 20 } : {}),
    });
  const speechLease = gpuAsrSelected()
    ? work => withGpuLease(work)
    : work => withGpuLease(work, fileURLToPath(new URL('../.video-scout/asr-v05.sqlite', import.meta.url)));
  let platform = normalizePlatformTranscript(identity, response);
  if (heldFullEvidence(cache, platform)) platform = pending(identity, 'SUBTITLE_SEMANTIC_MISMATCH');
  const platformReady = platform.status === 'EVIDENCE_READY';
  if (platformReady && !(scope === 'full' && inspectPriorAsr)) return save(platform);
  if (scope === 'full') {
    if (!fullAsr || !(platformReady ||
      ['SUBTITLE_UNAVAILABLE','EVIDENCE_EMPTY','SUBTITLE_SEMANTIC_MISMATCH'].includes(platform.error_code))) return platform;
    try {
      const result = await transcribeFull(identity, speechLease, {probeEmptyAsr});
      const evidence = normalizeLocalTranscript(identity, result);
      const asr_check = {audio_seconds: result.duration, cue_count: evidence.segments.length,
        error_code: evidence.error_code, timestamp_issues: evidence.timestamp_issues,
        invalid_cue_count: evidence.invalid_cue_count, timestamp_repairs: evidence.timestamp_repairs,
        no_vad: result.no_vad};
      if (platformReady) return {...save(platform), asr_check};
      const checked = {...evidence, platform_error: platform.error_code, asr_check};
      return evidence.status === 'EVIDENCE_READY' ? save(checked) : checked;
    } catch (error) {
      if (platformReady) return {...save(platform), asr_check: {media_error: mediaError(error)}};
      return pending(identity,'FULL_ASR_UNAVAILABLE',{media_error:mediaError(error),platform_error:platform.error_code});
    }
  }
  let asr = platform;
  const mayUseFallback = ['SUBTITLE_UNAVAILABLE', 'SUBTITLE_SEMANTIC_MISMATCH', 'EVIDENCE_EMPTY', 'EVIDENCE_GAP'].includes(platform.error_code);
  if (introAsr && mayUseFallback) {
    try {
      const result = await transcribeIntro(identity, speechLease);
      asr = validated(identity, 'asr', result.language, result.segments);
      asr = { ...asr, platform_error: platform.error_code, media: { device: result.device, audio_seconds: result.duration,
        bytes: result.bytes, elapsed_ms: result.elapsed_ms } };
      if (asr.status === 'EVIDENCE_READY' && (asr.segments.length || !ocr)) return save(asr);
    } catch (error) {
      asr = pending(identity, 'INTRO_ASR_UNAVAILABLE', { media_error: mediaError(error),
        platform_error: platform.error_code });
    }
  }
  if (!ocr || !mayUseFallback) return asr;
  if (asr.status === 'EVIDENCE_READY') asr = save(asr);
  try {
    const result = await readIntroFrames(identity);
    // Frame readings need separate confirmation before they can count as trusted dialogue.
    const ocrFrames = result.frames.filter(frame => frame.text.trim());
    return { ...asr, ocr_frames: ocrFrames, ocr_bytes: result.bytes,
      ocr_status: ocrFrames.length ? 'OCR_REQUIRES_SEMANTIC_VERIFICATION' : 'OCR_EMPTY' };
  } catch (error) {
    return { ...asr, ocr_status: error.diagnostic ?? 'LOCAL_OCR_ERROR' };
  }
}

function mediaError(error) {
  if (error.errcode === 5) return 'GPU_LEASE_BUSY';
  if (error.name === 'TimeoutError' || error.killed) return 'MEDIA_TIMEOUT';
  return error.diagnostic ?? 'LOCAL_ASR_ERROR';
}
