import { pathToFileURL } from 'node:url';
import { FeedError, normalizeBatch, recentCards } from './discovery-cards.mjs';
import { homeFeedParams, openDiscoveryHttp } from './discovery-http-v04.mjs';

const riskHttp = new Set([403, 412, 429]);
const riskPlatform = new Set([-352, -403, -412, -509, -799]);

function setFailure(result, error, stage) {
  const safe = error instanceof FeedError ? error : new FeedError('DISCOVERY_ERROR');
  const { code, httpStatus, platformCode } = safe;
  result.error = { stage, code, http_status: httpStatus, platform_code: platformCode };
  result.stop_reason = riskHttp.has(httpStatus) || riskPlatform.has(platformCode) ? 'RISK_CONTROL' : 'UPSTREAM_ERROR';
}

async function readHome(result, http, wbi, limit, refreshes) {
  const seen = new Set();
  let empty = 0;
  try {
    for (let refresh = 1; refresh <= refreshes && result.videos.length < limit; refresh++) {
      const remaining = limit - result.videos.length;
      const parameters = homeFeedParams(wbi, refresh, Math.min(20, remaining));
      result.batch_requests++;
      const page = await http.request('home', parameters);
      const fetchedAt = new Date().toISOString();
      const { stats, videos } = normalizeBatch(page?.item, seen, fetchedAt, remaining, refresh);
      result.batches.push({ refresh, fetched_at: fetchedAt, ...stats });
      result.videos.push(...videos);
      if (stats.followed) result.personalization = 'verified';
      empty = videos.length ? 0 : empty + 1;
      if (!stats.valid || empty === 2) {
        result.stop_reason = stats.valid ? 'DUPLICATE_SATURATION' : 'NO_VALID_CARDS';
        break;
      }
    }
    result.stop_reason ??= result.videos.length === limit ? 'TARGET_REACHED' : 'REQUEST_BUDGET';
  } catch (error) {
    setFailure(result, error, 'home');
  }
}

async function readFollowing(result, http, limit, maxPages, started) {
  const seen = new Set();
  const offsets = new Set();
  let offset;
  try {
    for (let page = 1; page <= maxPages && result.videos.length < limit; page++) {
      result.requests++;
      const data = await http.request('following', offset ? { type: 'video', offset } : { type: 'video' });
      const { items, has_more, offset: next } = data ?? {};
      if (!Array.isArray(items) || items.length > 60 || typeof has_more !== 'boolean') {
        throw new FeedError('INVALID_FEED_RESPONSE');
      }
      const { videos, filtered, duplicate } = recentCards(items, started, page, seen, limit - result.videos.length);
      result.pages.push({ page, raw: items.length, selected: videos.length, filtered, duplicate,
        over_budget: items.length - videos.length - filtered - duplicate, has_more });
      result.videos.push(...videos);
      if (!has_more) {
        result.stop_reason = 'END_OF_FEED';
        break;
      }
      if (typeof next !== 'string' || !next.trim() || next.length > 256 || offsets.has(next)) {
        result.stop_reason = 'CURSOR_UNAVAILABLE';
        break;
      }
      offsets.add(next);
      offset = next;
    }
    result.stop_reason ??= result.videos.length === limit ? 'TARGET_REACHED' : 'REQUEST_BUDGET';
  } catch (error) {
    setFailure(result, error, 'following');
  }
}

export async function discoverFeeds({
  homeLimit = 200, followingLimit = 50, homeRefreshes = 16, followingPages = 6,
} = {}, httpOptions) {
  const started = Date.now();
  const home = { source: 'home_feed', login_verified: false, personalization: 'unknown',
    batch_requests: 0, batches: [], videos: [], error: null, stop_reason: null };
  const following = { source: 'following_recent', login_verified: false,
    requests: 0, pages: [], videos: [], error: null, stop_reason: null };
  const result = { login_verified: false, requests: 0, home, following, videos: [],
    cross_source_duplicates: 0, error: null, stop_reason: null };
  let http;
  let stage = 'startup';
  try {
    if (!Number.isInteger(homeLimit) || homeLimit < 0 || homeLimit > 200 ||
        !Number.isInteger(followingLimit) || followingLimit < 0 || followingLimit > 50 ||
        homeLimit + followingLimit === 0 ||
        !Number.isInteger(homeRefreshes) || homeRefreshes < 1 || homeRefreshes > 16 ||
        !Number.isInteger(followingPages) || followingPages < 1 || followingPages > 8) {
      throw new FeedError('INVALID_BUDGET');
    }
    stage = 'credentials';
    http = await openDiscoveryHttp(httpOptions);
    stage = 'login';
    const nav = await http.request('login');
    http.assertLogin(nav);
    result.login_verified = true;
    if (homeLimit) {
      home.login_verified = true;
      await readHome(home, http, nav.wbi_img, homeLimit, homeRefreshes);
    } else home.stop_reason = 'SOURCE_DISABLED';
    if (!followingLimit) following.stop_reason = 'SOURCE_DISABLED';
    else if (home.error) following.stop_reason = 'NOT_RUN_AFTER_HOME_ERROR';
    else {
      following.login_verified = true;
      await readFollowing(following, http, followingLimit, followingPages, started);
    }
    const byBv = new Map();
    for (const video of [...home.videos, ...following.videos]) {
      const existing = byBv.get(video.bvid);
      if (existing) {
        existing.sources.push(video.source);
        result.cross_source_duplicates++;
      } else byBv.set(video.bvid, { ...video, sources: [video.source] });
    }
    result.videos = [...byBv.values()];
    const failed = home.error ? home : following.error ? following : null;
    result.error = failed?.error ?? null;
    result.stop_reason = failed?.stop_reason ?? 'SOURCES_FINISHED';
  } catch (error) {
    setFailure(result, error, stage);
    home.stop_reason = following.stop_reason = 'NOT_STARTED';
  }
  return { ...result, requests: http?.requests ?? 0, elapsed_ms: Date.now() - started };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const [homeLimit, followingLimit] = args.map(Number);
  const result = await discoverFeeds({ homeLimit: args.length === 2 ? homeLimit : NaN, followingLimit });
  console.log(JSON.stringify(result));
  if (result.error) process.exitCode = 1;
}
