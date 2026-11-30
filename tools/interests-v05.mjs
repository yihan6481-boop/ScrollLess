import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withGpuLease } from './gpu-v04.mjs';
import { readTaxonomy, taxonomySnapshot } from './taxonomy-v05.mjs';

const taxonomyPath=fileURLToPath(new URL('../.video-scout/taxonomy-v2.md',import.meta.url));
const globalPrefix='- 全局跳过：';
const includePrefix='- 关注范围：';
const excludePrefix='- 跳过内容：';
const table='| 子类 | 关注内容 |\n| --- | --- |';
const key=name=>name.normalize('NFKC').toLowerCase();

function text(value,label,maximum=240) {
  const normalized=typeof value==='string' ? value.trim().replace(/\s+/g,' ').replace(/\|/g,'｜') : '';
  if(!normalized || normalized.length>maximum)throw new Error(label+'格式不正确');
  return normalized;
}

function values(input,label) {
  if(!Array.isArray(input))throw new Error(label+'需要列表');
  return [...new Set(input.map(value=>text(value,label)))];
}

function parse(markdown) {
  const document=markdown.replace(/\r\n/g,'\n');
  const match=/^(## 3\.[^\n]*\n)([\s\S]*?)(?=^## 4\.)/m.exec(document);
  taxonomySnapshot(document);
  const active=match[2];
  const headings=[...active.matchAll(/^###\s+(\d{2})(?:[｜|]\s*|\s+)(.+)$/gm)];
  const preface=active.slice(0,headings[0]?.index??active.length);
  const exclude=preface.split('\n').filter(line=>line.startsWith(globalPrefix)).map(line=>line.slice(globalPrefix.length));
  const topics=headings.map((heading,index)=>({
    id:heading[1],name:heading[2].trim(),
    body:active.slice(heading.index+heading[0].length,headings[index+1]?.index??active.length).trim(),
  }));
  if(!topics.length) {
    for(const line of active.split('\n')) {
      const row=/^\|\s*(\d{2})\.\d{2}\s+([^|]+)\|/.exec(line);
      if(!row)continue;
      const group=topics.find(item=>item.id===row[1]);
      if(group)group.body+='\n'+line;
      else topics.push({id:row[1],name:row[2].trim(),body:table+'\n'+line});
    }
  }
  return {
    document,match,topics,exclude,
    preface:headings.length ? preface.split('\n').filter(line=>!line.startsWith(globalPrefix)).join('\n').trim() : '',
  };
}

function topicSummary({name,body}) {
  const result={name};
  for(const [field,prefix] of [['include',includePrefix],['exclude',excludePrefix]]) {
    const line=body.split('\n').find(item=>item.startsWith(prefix));
    if(line)result[field]=line.slice(prefix.length);
  }
  return result;
}

export function listInterests(markdown) {
  const {topics,exclude}=parse(markdown);
  return {topics:topics.map(topicSummary),exclude};
}

function editTopic(topic,patch) {
  const next={...topicSummary(topic)};
  const instructions=[[includePrefix,'include'],[excludePrefix,'exclude']];
  for(const [,field] of instructions) {
    if(Object.hasOwn(patch,field))next[field]=patch[field]===null ? null : text(patch[field],field==='include'?'关注范围':'跳过内容');
  }
  const lines=instructions.filter(([,field])=>next[field]).map(([prefix,field])=>prefix+next[field]);
  const current=topic.body.split('\n').filter(line=>!line.startsWith(includePrefix)&&!line.startsWith(excludePrefix)).join('\n').trim();
  if(current)return {...topic,body:[...lines,current].join('\n\n')};
  return {...topic,body:[...lines,table+'\n| '+topic.id+'.01 '+topic.name+' | 按本主题及上方用户说明筛选 |'].join('\n\n')};
}

export function editInterests(markdown,mode,input) {
  if(!['set','update'].includes(mode)||!input||typeof input!=='object'||Array.isArray(input)||
      Object.keys(input).some(field=>!['topics','remove','exclude'].includes(field))||
      (mode==='set'&&(!Array.isArray(input.topics)||Object.hasOwn(input,'remove')))) {
    throw new Error('无效的兴趣配置');
  }
  const old=parse(markdown);
  const source=Object.hasOwn(input,'topics')?input.topics:[];
  if(!Array.isArray(source))throw new Error('兴趣主题需要列表');
  const patches=source.map(topic=>{
    if(!topic||Array.isArray(topic)||typeof topic!=='object'||
        Object.keys(topic).some(field=>!['name','include','exclude'].includes(field)))throw new Error('无效的兴趣主题');
    return {...topic,name:text(topic.name,'兴趣主题',80)};
  });
  const remove=Object.hasOwn(input,'remove')?values(input.remove,'待移除主题').map(key):[];
  const names=patches.map(topic=>key(topic.name));
  if(new Set(names).size!==names.length||names.some(name=>remove.includes(name)))throw new Error('兴趣变更有重名或冲突');
  let topics=mode==='set'?[]:old.topics;
  for(const name of remove) {
    if(!topics.some(topic=>key(topic.name)===name))throw new Error('找不到主题：'+name);
  }
  const used=new Set(topics.map(topic=>topic.id));
  topics=topics.filter(topic=>!remove.includes(key(topic.name)));
  for(const patch of patches) {
    const index=topics.findIndex(topic=>key(topic.name)===key(patch.name));
    if(index!==-1) {
      topics[index]=editTopic(topics[index],patch);
      continue;
    }
    const id=Array.from({length:99},(_,index)=>String(index+1).padStart(2,'0')).find(id=>!used.has(id));
    if(!id)throw new Error('兴趣主题超过编号上限');
    used.add(id);
    topics.push(editTopic({id,name:patch.name,body:''},patch));
  }
  if(!topics.length)throw new Error('至少保留一个兴趣主题');
  const exclude=Object.hasOwn(input,'exclude')?values(input.exclude,'全局跳过项'):mode==='set'?[]:old.exclude;
  const {document,match}=old;
  const blocks=[
    mode==='update'?old.preface:'',
    exclude.map(rule=>globalPrefix+rule).join('\n'),
    ...topics.map(({id,name,body})=>'### '+id+'｜'+name+'\n\n'+body),
  ].filter(Boolean);
  const active='## 3. 主动关注主题\n\n'+blocks.join('\n\n')+'\n\n';
  const next=mode==='set'
    ? '# ScrollLess 兴趣\n\n'+active+'## 4. 按需主题\n\n由当次请求决定。\n'
    : document.slice(0,match.index)+active+document.slice(match.index+match[0].length);
  taxonomySnapshot(next);
  return next;
}

export function readInterestInput(file) {
  return JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
}

export async function interestsCommand(action,file) {
  if(action==='show'&&!file)return listInterests(readTaxonomy());
  if(!['set','update'].includes(action)||!file)throw new Error('使用 interests show 或 interests set/update FILE');
  const input=readInterestInput(file);
  mkdirSync(dirname(taxonomyPath),{recursive:true});
  return withGpuLease(()=>{
    const next=editInterests(readTaxonomy(),action,input);
    const temp=taxonomyPath+'.'+randomUUID()+'.tmp';
    writeFileSync(temp,next,{encoding:'utf8',flag:'wx'});
    try {
      renameSync(temp,taxonomyPath);
    } catch(error) {
      unlinkSync(temp);
      throw error;
    }
    return listInterests(next);
  },taxonomyPath+'.lock.sqlite');
}
