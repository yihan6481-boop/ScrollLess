import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverFeeds } from './discovery-adapter-v04.mjs';
import { homeFeedParams } from './discovery-http-v04.mjs';

const ids = ['BV1Wj3y68EUD', 'BV1SJeK6pEjG', 'BV1Ejnn6yERo', 'BV1rPWd6nEpP'];
const keys = {
  img_url: 'https://i0.hdslb.com/bfs/wbi/0123456789ABCDEF0123456789abcdef.png',
  sub_url: 'https://i0.hdslb.com/bfs/wbi/ZYXWVUTSRQPONMLKJIHGFEDCBA987654.png',
};
const account = { sessdata: 'synthetic%2Ctest', bili_jct: 'synthetic', dedeuserid: '42' };
const success = data => Response.json({ code: 0, data });
const loggedIn = () => success({ isLogin: true, mid: 42, wbi_img: keys });
const pubdate = Math.floor(Date.now() / 1000) - 123;
const video = (bvid, options) => ({
  goto: 'av', bvid, title: ' 标题 ', owner: { name: ' 作者 ' }, duration: 42, pubdate,
  is_followed: 1, stat: { view: 12, like: 3, favorite: 1 }, ...options,
});
const dynamic = (bvid, published = pubdate) => ({
  type: 'DYNAMIC_TYPE_AV',
  modules: {
    module_author: { name: '作者', pub_ts: published },
    module_dynamic: { major: { archive: { title: '标题', bvid, duration_text: '00:42' } } },
  },
});

function scripted(...replies) {
  const calls = [];
  return {
    calls,
    options: {
      credentialSource: async () => account,
      intervalMs: 0,
      async fetchImpl(url, init) {
        assert.equal(url.origin, 'https://api.bilibili.com');
        assert.equal(init.method, 'GET');
        assert.equal(init.redirect, 'manual');
        assert.match(init.headers.Cookie, /^SESSDATA=synthetic%2Ctest;/);
        calls.push({ url, at: performance.now() });
        const reply = replies[calls.length - 1];
        assert.ok(reply, 'unexpected request');
        return reply(url, init);
      },
    },
  };
}

test('WBI parameters match the V0.3 signature on a fixed vector', () => {
  const p = homeFeedParams(keys, 2, 10, 1794700000000);
  assert.deepEqual(p, { web_location: 1430650, fresh_type: 4, feed_version: 'V8', homepage_ver: 1,
    fresh_idx: 2, fresh_idx_1h: 2, brush: 2, ps: 10, wts: 1794700000, w_rid: '68e985455cdafaa8ad77c614d52f8e1d' });
});

test('preserves source fields, offsets, request spacing and duplicates across pages and sources', async () => {
  const { options, calls } = scripted(
    loggedIn,
    () => success({ item: [video(ids[0]), video(ids[0]), video(ids[1], { is_ad: true })] }),
    () => success({ item: [video(ids[0]), video(ids[1])] }),
    () => success({ items: [dynamic(ids[0]), dynamic(ids[2], pubdate - 8 * 86400), null], has_more: true, offset: 'next' }),
    () => success({ items: [dynamic(ids[0]), dynamic(ids[3])], has_more: false }),
  );
  const result = await discoverFeeds({ homeLimit: 2, followingLimit: 2 }, { ...options, intervalMs: 25 });
  assert.equal(result.error, null);
  assert.equal(result.login_verified, true);
  assert.equal(result.requests, 5);
  for (let index = 1; index < calls.length; index++) assert.ok(calls[index].at - calls[index - 1].at >= 22);
  assert.equal(calls[1].url.searchParams.get('ps'), '2');
  assert.equal(calls[2].url.searchParams.get('ps'), '1');
  assert.equal(calls[2].url.searchParams.get('fresh_idx'), '2');
  assert.equal(calls[3].url.searchParams.get('type'), 'video');
  assert.equal(calls[4].url.searchParams.get('offset'), 'next');
  assert.equal(result.home.personalization, 'verified');
  assert.equal(result.home.batches[0].duplicate, 1);
  assert.equal(result.home.batches[1].duplicate, 1);
  assert.equal(result.following.pages[1].duplicate, 1);
  assert.equal(result.home.stop_reason, 'TARGET_REACHED');
  assert.equal(result.following.stop_reason, 'END_OF_FEED');
  assert.equal(result.cross_source_duplicates, 1);
  const { fetched_at, ...card } = result.home.videos[0];
  assert.deepEqual(card, {
    bvid: ids[0], source: 'home_feed', title: '标题', author: '作者', duration_seconds: 42,
    source_url: `https://www.bilibili.com/video/${ids[0]}/`, published_at: new Date(pubdate * 1000).toISOString(),
    batch: 1, rank: 1, followed: true, stats: { view: 12, like: 3, favorite: 1 },
  });
  assert.ok(Number.isFinite(Date.parse(fetched_at)));
  assert.equal(result.following.videos[0].publication_basis, 'original_video_dynamic');
  assert.deepEqual(result.videos[0].sources, ['home_feed', 'following_recent']);
  assert.deepEqual(result.videos.map(row => row.bvid), [ids[0], ids[1], ids[3]]);
  assert.doesNotMatch(JSON.stringify(result), /synthetic|w_rid|https:\/\/i0\.hdslb/);
});

test('stops on repeated cursors, duplicate-saturated refreshes and request exhaustion', async () => {
  const first = () => success({ item: [video(ids[0])] });
  const more = () => success({ items: [dynamic(ids[0])], has_more: true, offset: 'same' });
  const { options } = scripted(loggedIn, first, first, first, more, more);
  const result = await discoverFeeds({ homeLimit: 10, followingLimit: 5 }, options);
  assert.equal(result.home.stop_reason, 'DUPLICATE_SATURATION');
  assert.equal(result.home.batch_requests, 3);
  assert.equal(result.following.stop_reason, 'CURSOR_UNAVAILABLE');
  assert.equal(result.following.requests, 2);
  const limited = scripted(loggedIn, first, more);
  const budget = await discoverFeeds({ homeLimit: 10, followingLimit: 5, homeRefreshes: 1, followingPages: 1 }, limited.options);
  assert.equal(budget.home.stop_reason, 'REQUEST_BUDGET');
  assert.equal(budget.following.stop_reason, 'REQUEST_BUDGET');
});

test('blocks missing credentials, invalid budgets, unverified logins and mismatched accounts', async () => {
  const inactive = scripted();
  const bad = await discoverFeeds({ homeLimit: 201 }, inactive.options);
  assert.equal(bad.error.code, 'INVALID_BUDGET');
  const credentials = await discoverFeeds({}, {
    ...inactive.options, credentialSource: () => ({ ...account, sessdata: 'bad;injected=test' }),
  });
  assert.equal(credentials.error.code, 'CREDENTIAL_FORMAT_UNSUPPORTED');
  assert.equal(inactive.calls.length, 0);
  for (const [profile, code] of [[{ isLogin: false }, 'LOGIN_REQUIRED'], [{ isLogin: true, mid: 99 }, 'LOGIN_ACCOUNT_MISMATCH']]) {
    const { options, calls } = scripted(() => success(profile));
    const result = await discoverFeeds({}, options);
    assert.equal(result.error.code, code);
    assert.equal(result.login_verified, false);
    assert.equal(calls.length, 1);
  }
  const brokenWbi = scripted(() => success({ isLogin: true, mid: 42 }));
  const result = await discoverFeeds({}, brokenWbi.options);
  assert.equal(result.error.code, 'WBI_KEYS_UNAVAILABLE');
  assert.equal(result.requests, 1);
});

test('rejects access restrictions, redirects and malformed or oversized responses without retry', async () => {
  for (const [reply, code, stop] of [
    [() => new Response(null, { status: 403 }), 'HTTP_ERROR', 'RISK_CONTROL'],
    [() => new Response(null, { status: 429 }), 'HTTP_ERROR', 'RISK_CONTROL'],
    [() => Response.json({ code: -352, message: 'ignored' }), 'PLATFORM_ERROR', 'RISK_CONTROL'],
    [() => Response.redirect('https://example.com'), 'HTTP_ERROR', 'UPSTREAM_ERROR'],
    [() => new Response('invalid text'), 'INVALID_JSON_RESPONSE', 'UPSTREAM_ERROR'],
    [() => new Response('x'.repeat(1024 * 1024 + 1)), 'RESPONSE_TOO_LARGE', 'UPSTREAM_ERROR'],
    [() => success({ item: {} }), 'INVALID_FEED_SHAPE', 'UPSTREAM_ERROR'],
  ]) {
    const { options, calls } = scripted(loggedIn, reply);
    const result = await discoverFeeds({}, options);
    assert.equal(result.home.error.code, code);
    assert.equal(result.home.stop_reason, stop);
    assert.equal(result.following.stop_reason, 'NOT_RUN_AFTER_HOME_ERROR');
    assert.equal(result.requests, 2);
    assert.equal(calls.length, 2);
  }
  const bad = scripted(loggedIn, () => success({ items: [], has_more: 'true' }));
  assert.equal((await discoverFeeds({ homeLimit: 0 }, bad.options)).following.error.code, 'INVALID_FEED_RESPONSE');
});

test('times out an unfinished response and discards raw network errors', async () => {
  const idle = scripted(loggedIn, (url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(new Error('private error')), { once: true });
    },
  })));
  // Keep the event loop alive while the native timeout signal is pending.
  const timer = setTimeout(() => {}, 200);
  try {
    const result = await discoverFeeds({}, { ...idle.options, timeoutMs: 25 });
    assert.equal(result.home.error.code, 'REQUEST_TIMEOUT');
    assert.equal(result.requests, 2);
    assert.doesNotMatch(JSON.stringify(result), /private error/);
  } finally {
    clearTimeout(timer);
  }
});
