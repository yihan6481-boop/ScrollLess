import { access, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const byteLimit = 4 * 1024 * 1024;
const seconds = 20;
const fail = code => Object.assign(new Error(code), { diagnostic: code });

export async function localFfmpeg() {
  const custom = process.env.SCROLLLESS_FFMPEG ?? process.env.VIDEO_SCOUT_FFMPEG;
  if (custom) {
    if (!isAbsolute(custom)) throw fail('FFMPEG_PATH_NOT_ABSOLUTE');
    return custom;
  }
  const root = join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Lenovo', 'LegionZone');
  for (const version of (await readdir(root).catch(() => [])).sort().reverse()) {
    const path = join(root, version, 'SEGamingAI', 'services', 'editor', 'ffmpeg.exe');
    if (await access(path).then(() => true, () => false)) return path;
  }
  return 'ffmpeg.exe';
}

export function prefixEnd(index, end) {
  if (index.length < 32 || index.toString('ascii', 4, 8) !== 'sidx') throw fail('NO_DASH_INDEX');
  const version = index[8];
  if (version !== 0 && version !== 1) throw fail('INVALID_DASH_INDEX');
  const scale = index.readUInt32BE(16);
  const countAt = version === 0 ? 30 : 38;
  if (index.length < countAt + 2) throw fail('INVALID_DASH_INDEX');
  const offset = version === 0 ? index.readUInt32BE(24) : Number(index.readBigUInt64BE(28));
  if (index.length < countAt + 2 || !scale || !Number.isSafeInteger(offset)) throw fail('INVALID_DASH_INDEX');
  const count = index.readUInt16BE(countAt);
  if (!count || countAt + 2 + 12 * count > index.length) throw fail('INVALID_DASH_INDEX');
  let length = end + 1 + offset;
  let ticks = 0;
  for (let n = 0; n < count && ticks < seconds * scale; n++) {
    const at = countAt + 2 + 12 * n;
    const size = index.readUInt32BE(at);
    if (size >>> 31) throw fail('NESTED_DASH_INDEX');
    length += size;
    ticks += index.readUInt32BE(at + 4);
    if (length > byteLimit) throw fail('MEDIA_BYTE_BUDGET');
  }
  return length - 1;
}
