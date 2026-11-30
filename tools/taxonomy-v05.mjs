import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

const examplePath = new URL('../docs/interests-example.md', import.meta.url);
const legacyPath = new URL('../.video-scout/taxonomy-v2.md', import.meta.url);
export const interestsPath = new URL('../.video-scout/interests.md', import.meta.url);
export const readExampleTaxonomy = () => readFileSync(examplePath, 'utf8');

// Older runs could record topic skips without storing a taxonomy snapshot.
export const legacyTaxonomyHashes = new Set([
  '76f7165eb1782736a79d3a4c6d149e940eeb243deee03f9a91de5ffae7593601',
  '7e81f4a4169a851ab7a283424be4c3f64b4bc183e03ca21c3c7c7363bee1b30c',
]);

function readOrFallback(path, fallback) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback();
  }
}

export const readLegacyTaxonomy = () => readOrFallback(legacyPath, readExampleTaxonomy);
export const readTaxonomy = () => readOrFallback(interestsPath, readLegacyTaxonomy);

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
