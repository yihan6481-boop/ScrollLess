import { discoverFeeds } from './discovery-adapter-v04.mjs';

export async function discoverBatch(homeLimit,followingLimit,{target=null,signal,discover=discoverFeeds}={}) {
  if (target!==null && (!Number.isSafeInteger(target) || target<1 || target>250)) {
    throw new Error('INVALID_EVALUATION_TARGET');
  }
  const rounds=[];
  const seen=new Map();
  for(let attempt=0;attempt<(target===null?1:4);attempt++) {
    if(signal?.aborted)break;
    const missing=target===null?0:target-seen.size;
    const limits=attempt===0?{homeLimit,followingLimit}:
      {homeLimit:Math.min(200,Math.max(20, missing*2)),followingLimit:0};
    const result=await discover(limits,{signal});
    const {videos:home,...homeAudit}=result.home;
    const {videos:following,...followingAudit}=result.following;
    for(const item of [...home,...following]) {
      const existing=seen.get(item.bvid);
      if(existing) {
        if(!existing.sources.includes(item.source)) existing.sources.push(item.source);
      } else if(target===null || seen.size<target) seen.set(item.bvid,{...item,sources:[item.source]});
    }
    rounds.push({...result,home:{...homeAudit,received:home.length,requested:limits.homeLimit},
      following:{...followingAudit,received:following.length,requested:limits.followingLimit},videos:undefined});
    if(result.error || target===null || seen.size>=target)break;
  }
  const first=rounds[0];
  if (!first) throw new Error('DISCOVERY_ABORTED');
  const error=rounds.find(round=>round.error)?.error ??
    (target!==null&&seen.size<target?{stage:'target',code:'EVALUATION_BATCH_SHORTFALL'}:null);
  return {candidates:[...seen.values()],audit:{...first,error,target,unique:seen.size,
    ...(target!==null?{rounds}:{}),
  }};
}
