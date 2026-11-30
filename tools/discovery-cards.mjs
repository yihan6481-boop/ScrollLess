export class FeedError extends Error {
  constructor(code, httpStatus = null, platformCode = null) {
    super(code);
    this.code = code;
    this.httpStatus = httpStatus;
    this.platformCode = platformCode;
  }
}

export function normalizeBatch(items, seen, fetchedAt, limit, batch) {
  if (!Array.isArray(items) || items.length > 30) throw new FeedError('INVALID_FEED_SHAPE');
  const stats = { returned: items.length, filtered: 0, valid: 0, duplicate: 0, over_budget: 0, followed: 0 };
  const videos = [];
  for (const [index, item] of items.entries()) {
    if (item?.goto !== 'av' || item.is_ad || item.ad_info ||
        !/^BV[A-Za-z0-9]{10}$/.test(item.bvid ?? '') ||
        typeof item.title !== 'string' || !item.title.trim() ||
        typeof item.owner?.name !== 'string' || !item.owner.name.trim() ||
        !Number.isSafeInteger(item.duration) || item.duration <= 0) {
      stats.filtered++;
      continue;
    }
    stats.valid++;
    if (item.is_followed === 1) stats.followed++;
    if (seen.has(item.bvid)) {
      stats.duplicate++;
      continue;
    }
    seen.add(item.bvid);
    if (videos.length >= limit) {
      stats.over_budget++;
      continue;
    }
    videos.push({
      bvid: item.bvid,
      title: item.title.trim().slice(0, 250),
      author: item.owner.name.trim().slice(0, 80),
      duration_seconds: item.duration,
      source_url: `https://www.bilibili.com/video/${item.bvid}/`,
      source: 'home_feed',
      fetched_at: fetchedAt,
      published_at: Number.isSafeInteger(item.pubdate) && item.pubdate > 0 && item.pubdate <= 8640000000000
        ? new Date(item.pubdate * 1000).toISOString() : null,
      ...(batch === undefined ? {} : { batch, rank: index + 1, followed: item.is_followed === 1,
        stats: Object.fromEntries(['view', 'like', 'favorite'].flatMap(key =>
          Number.isSafeInteger(item.stat?.[key]) && item.stat[key] >= 0 ? [[key, item.stat[key]]] : [])) }),
    });
  }
  return { stats, videos };
}

export function recentCards(items, now, page, seen, limit) {
  const videos = [];
  let filtered = 0;
  let duplicate = 0;
  const fetched_at = new Date(now).toISOString();
  for (const [rank, item] of items.entries()) {
    const author = item?.modules?.module_author;
    const archive = item?.modules?.module_dynamic?.major?.archive;
    const seconds = String(archive?.duration_text ?? '').split(':');
    const duration_seconds = seconds.every(s => /^\d{1,4}$/.test(s))
      ? seconds.reduce((sum, part) => sum * 60 + Number(part), 0) : 0;
    const ts = Number(author?.pub_ts) * 1000;
    if (item?.type !== 'DYNAMIC_TYPE_AV' || item.orig || item.is_top ||
        !/^BV[A-Za-z0-9]{10}$/.test(archive?.bvid ?? '') ||
        typeof archive?.title !== 'string' || !archive.title.trim() ||
        typeof author?.name !== 'string' || !author.name.trim() || !duration_seconds ||
        !Number.isFinite(ts) || ts > now || ts < now - 7 * 86400000) {
      filtered++;
      continue;
    }
    const bvid = archive.bvid;
    if (seen.has(bvid)) { duplicate++; continue; }
    if (videos.length >= limit) continue;
    seen.add(bvid);
    videos.push({ bvid, title: archive.title.slice(0, 250), author: author.name.slice(0, 80),
      source: 'following_recent', published_at: new Date(ts).toISOString(),
      publication_basis: 'original_video_dynamic', fetched_at, duration_seconds,
      batch: page, rank: rank + 1, source_url: `https://www.bilibili.com/video/${bvid}/` });
  }
  return { videos, filtered, duplicate };
}
