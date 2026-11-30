import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

const path = new URL('../docs/content-taxonomy-v2.md', import.meta.url);
export const readExampleTaxonomy = () => readFileSync(path, 'utf8');

export function readTaxonomy() {
  try {
    return readFileSync(new URL('../.video-scout/taxonomy-v2.md', import.meta.url),'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return readExampleTaxonomy();
  }
}

export function taxonomySnapshot(markdown) {
  const active = /^## 3\.[^\r\n]*\r?\n([\s\S]*?)(?=^## 4\.)/m.exec(markdown)?.[1]?.trim();
  if (!active) throw new Error('INVALID_TAXONOMY: 检查第 3 节与第 4 节标题');
  const codes = [];
  let heading;
  for (const line of active.split(/\r?\n/)) {
    const section = /^###\s+(\d{2})[｜|\s]/.exec(line);
    if (section) heading = section[1];
    if (!/^\|\s*\d/.test(line)) continue;
    const code = /^\|\s*(\d{2}\.\d{2})\s+[^|]+\|\s*[^|]+\|/.exec(line)?.[1];
    if (!code || (heading && !code.startsWith(heading + '.')) || codes.includes(code)) {
      throw new Error('INVALID_TAXONOMY: 检查分类行 ' + line);
    }
    codes.push(code);
  }
  if (!codes.length) throw new Error('INVALID_TAXONOMY: 第 3 节需要至少一个有效子类');
  return {active,codes,hash:createHash('sha256').update(active).digest('hex')};
}
