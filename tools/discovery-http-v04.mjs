import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { FeedError } from './discovery-cards.mjs';

const origin = 'https://api.bilibili.com';
const routes = {
  login: ['/x/web-interface/nav', 128 * 1024],
  home: ['/x/web-interface/wbi/index/top/feed/rcmd', 1024 * 1024],
  following: ['/x/polymer/web-dynamic/v1/feed/all', 2 * 1024 * 1024],
};
const keyOrder = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];
const cookieValue = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]{1,4096}$/;

async function localCredentialSource() {
  const envCredentials = {
    sessdata: process.env.BILIBILI_SESSDATA,
    bili_jct: process.env.BILIBILI_BILI_JCT,
    dedeuserid: process.env.BILIBILI_DEDEUSERID,
  };
  if (Object.values(envCredentials).some(value => value !== undefined)) return envCredentials;
  const config = await open(join(homedir(), '.bilibili-mcp', 'config.json'), 'r');
  try {
    if (!(await config.stat()).isFile()) throw new FeedError('CREDENTIAL_FORMAT_UNSUPPORTED');
    const bytes = Buffer.alloc(16 * 1024 + 1);
    const { bytesRead } = await config.read({ buffer: bytes });
    if (bytesRead >= bytes.length) throw new FeedError('CREDENTIAL_FORMAT_UNSUPPORTED');
    const data = JSON.parse(bytes.toString('utf8', 0, bytesRead));
    if (!Number.isSafeInteger(data?.expiresAt)) throw new FeedError('CREDENTIAL_FORMAT_UNSUPPORTED');
    return data;
  } finally {
    await config.close();
  }
}

async function readSession(source) {
  let data;
  try {
    data = await source();
  } catch (error) {
    const code = error?.code === 'ENOENT' ? 'CREDENTIALS_UNAVAILABLE' :
      error instanceof SyntaxError ? 'CREDENTIAL_FORMAT_UNSUPPORTED' : 'CREDENTIALS_UNREADABLE';
    throw error instanceof FeedError ? error : new FeedError(code);
  }
  if (typeof data?.sessdata !== 'string' || !cookieValue.test(data.sessdata) ||
      typeof data.bili_jct !== 'string' || !cookieValue.test(data.bili_jct) ||
      typeof data.dedeuserid !== 'string' || !/^[1-9]\d{0,19}$/.test(data.dedeuserid)) {
    throw new FeedError('CREDENTIAL_FORMAT_UNSUPPORTED');
  }
  if (data.expiresAt !== undefined && data.expiresAt <= Date.now()) throw new FeedError('CREDENTIALS_EXPIRED');
  return {
    header: `SESSDATA=${data.sessdata}; bili_jct=${data.bili_jct}; DedeUserID=${data.dedeuserid}`,
    accountId: data.dedeuserid,
  };
}

async function boundedJson(response, limit) {
  const length = Number(response.headers.get('content-length'));
  if (length > limit) {
    await response.body?.cancel();
    throw new FeedError('RESPONSE_TOO_LARGE', response.status);
  }
  if (!response.body) throw new FeedError('INVALID_JSON_RESPONSE', response.status);
  const chunks = [];
  let count = 0;
  for await (const chunk of response.body) {
    count += chunk.length;
    if (count > limit) throw new FeedError('RESPONSE_TOO_LARGE', response.status);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, count).toString('utf8'));
  } catch {
    throw new FeedError('INVALID_JSON_RESPONSE', response.status);
  }
}

export async function openDiscoveryHttp({
  fetchImpl = globalThis.fetch, credentialSource = localCredentialSource,
  intervalMs = 1200, timeoutMs = 10_000, signal,
} = {}) {
  const session = await readSession(credentialSource);
  let nextRequestAt = 0;
  let requests = 0;
  return {
    get requests() { return requests; },
    async request(route, params = {}) {
      if (!Object.hasOwn(routes, route)) throw new FeedError('INVALID_DISCOVERY_ROUTE');
      const [path, limit] = routes[route];
      const url = new URL(path, origin);
      url.search = new URLSearchParams(params);
      const remaining = AbortSignal.timeout(timeoutMs);
      const deadline = signal ? AbortSignal.any([signal, remaining]) : remaining;
      try {
        const wait = nextRequestAt - performance.now();
        if (wait > 0) await delay(Math.ceil(wait), undefined, { signal: deadline });
        deadline.throwIfAborted();
        nextRequestAt = performance.now() + intervalMs;
        requests++;
        const response = await fetchImpl(url, {
          method: 'GET', redirect: 'manual', signal: deadline,
          headers: {
            Cookie: session.header, Referer: 'https://www.bilibili.com/',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            Accept: 'application/json',
          },
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new FeedError('HTTP_ERROR', response.status);
        }
        const payload = await boundedJson(response, limit);
        if (!Number.isSafeInteger(payload?.code)) throw new FeedError('INVALID_RESPONSE', response.status);
        if (payload.code !== 0) throw new FeedError('PLATFORM_ERROR', response.status, payload.code);
        return payload.data;
      } catch (error) {
        if (signal?.aborted) throw new FeedError('REQUEST_ABORTED');
        if (remaining.aborted) throw new FeedError('REQUEST_TIMEOUT');
        if (error instanceof FeedError) throw error;
        throw new FeedError('NETWORK_ERROR');
      }
    },
    assertLogin(data) {
      if (typeof data?.isLogin !== 'boolean') throw new FeedError('INVALID_LOGIN_RESPONSE');
      if (!data.isLogin) throw new FeedError('LOGIN_REQUIRED');
      const mid = data.mid;
      if (!((Number.isSafeInteger(mid) && mid > 0) || (typeof mid === 'string' && /^[1-9]\d*$/.test(mid)))) {
        throw new FeedError('INVALID_LOGIN_RESPONSE');
      }
      if (String(mid) !== session.accountId) throw new FeedError('LOGIN_ACCOUNT_MISMATCH');
    },
  };
}

export function homeFeedParams(wbi, refresh, size, now = Date.now()) {
  const imageKey = value => typeof value === 'string' && /\/([a-zA-Z0-9]{32})\.[a-zA-Z]+$/.exec(value)?.[1];
  const image = imageKey(wbi?.img_url);
  const sub = imageKey(wbi?.sub_url);
  if (!image || !sub) throw new FeedError('WBI_KEYS_UNAVAILABLE');
  const combined = image + sub;
  const mix = keyOrder.map(index => combined[index]).join('');
  const params = {
    web_location: 1430650, fresh_type: 4, feed_version: 'V8', homepage_ver: 1,
    fresh_idx: refresh, fresh_idx_1h: refresh, brush: refresh, ps: size, wts: Math.floor(now / 1000),
  };
  const query = Object.entries(params).sort(([a], [b]) => a < b ? -1 : 1).map(([key, value]) => `${key}=${value}`).join('&');
  return { ...params, w_rid: createHash('md5').update(query + mix).digest('hex') };
}
