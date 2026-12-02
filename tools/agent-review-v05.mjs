export function packReviewBatch(queue,runId,maxChars=48_000) {
  const ready=queue.list(runId).filter(task=>task.state==='PENDING_GPT_REVIEW'&&!queue.heldPages(task).length);
  const tasks=[];
  let oversize_task;
  let used=0;
  for(const task of ready) {
    const packet=queue.packet(task.id);
    const materials=queue.material(task);
    const pending_pages=packet.parts.length>1
      ? queue.progress(task.id).filter(part=>part.state!=='COMPLETE').map(part=>part.page) : [];
    const payload={task_id:task.id,bvid:packet.bvid,title:packet.title,subcategory:packet.subcategory,pending_pages,
      ...(packet.previous_review ? {previous_review:packet.previous_review} : {}),
      parts:materials.map(({page,duration,source,transcript_hash,segments})=>({page,duration,source,transcript_hash,segments}))};
    const length=JSON.stringify(payload).length;
    if(length>maxChars) {
      oversize_task ??= task.id;
      continue;
    }
    if(used+length>maxChars||tasks.length===5)break;
    tasks.push(payload);
    used+=length;
  }
  const shared=tasks.length ? queue.packet(tasks[0].task_id) : null;
  return {tasks,oversize_task:oversize_task??null,
    contract:shared?{rubric:shared.rubric,taxonomy:shared.taxonomy,dimensions:shared.dimensions,schema:shared.schema}:null};
}
