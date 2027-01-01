import {join,dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,readFile,readdir,writeFile,rename} from 'node:fs/promises';
import {openRegistry,parseRegistry} from '../runtime/registry.mjs';
import {isId,parseHistory,openHistory} from '../runtime/history.mjs';
import {openPilotOwner,sameTopic} from './owner.mjs';
const committed=async(...args)=>(await import('./committed.mjs')).committed(...args);

const hash=b=>createHash('sha256').update(b).digest('hex');
const valid=h=>typeof h==='string' && /^[a-f0-9]{64}$/.test(h);
const check=b=>{if(!b) throw Error('HANDOFF_CONFLICT');};
const stat=async p=>{try{return await lstat(p);}catch(e){if(e.code!=='ENOENT')throw e;}};
const file=async p=>{const s=await lstat(p);check(s.isFile()&&s.nlink===1&&s.size<=8388608);return readFile(p);};
const json=b=>JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(b));
const fields=new Set(['id','role','content','timestamp','name','agentId','topicId','attachments','finishReason','updatedAt','isThinking','contextUsage']);
function usage(u){
  return u && typeof u==='object'&&!Array.isArray(u) && Object.keys(u).length>0 &&
    Object.entries(u).every(([key,n])=>['inputTokens','outputTokens','prefixEstimate'].includes(key)&&Number.isSafeInteger(n)&&n>=0);
}
// Only an inert text transcript. Never add imported rows to replay.runs or a title input.
function transcript(bytes,t){
  const rows=json(bytes),ids=new Set();
  check(bytes.length<=8388608 && Array.isArray(rows) && rows.length>0 && rows.length<=10000);
  for(const m of rows){
    check(m && Object.keys(m).every(k=>fields.has(k)) && ['user','assistant'].includes(m.role) &&
      typeof m.id==='string' && /^[a-zA-Z0-9_-]{1,180}$/.test(m.id) && !ids.has(m.id) &&
      (!('isThinking' in m)||m.isThinking===false) &&
      (!('contextUsage' in m)||(m.role==='assistant'&&usage(m.contextUsage))) &&
      typeof m.content==='string' && /\S/.test(m.content) && (!('attachments' in m) || (Array.isArray(m.attachments)&&!m.attachments.length)) &&
      (!('name' in m)||typeof m.name==='string') && (!('agentId' in m)||m.agentId===t.ownerId) &&
      (!('topicId' in m)||m.topicId===t.topicId) && (!('finishReason' in m)||['completed','stop'].includes(m.finishReason)) &&
      ['timestamp','updatedAt'].every(k=>!(k in m)||(Number.isSafeInteger(m[k])&&m[k]>0)));
    ids.add(m.id);
  }
  return rows;
}
export async function readPrefix(dir,t,pin){
  const path=join(dir,'legacy.snapshot');
  if(pin===undefined){check(!await stat(path));return [];}
  const bytes=await file(path);
  check(valid(pin)&&hash(bytes)===pin);
  return transcript(bytes,t);
}
// CDS scans every .json, not just Store::path. Only idle receipt ledgers
// are safe to coexist; alternate spelling and misplaced pending work must fail closed.
export async function rustFence(root,topics){
  const ids=new Set(topics.map(t=>(t.ownerId+'/'+t.topicId).toLowerCase()));
  if(!ids.size)return;
  const db=join(dirname(root),'databases'),store=join(db,'chat_core');
  for(const p of [db,store]){const st=await stat(p);if(!st)return;check(st.isDirectory());}
  for(const name of await readdir(store)) if(name.endsWith('.json')){
    const r=json(await file(join(store,name)));
    check(typeof r?.topic?.ownerId==='string' && typeof r.topic.topicId==='string');
    if(!ids.has((r.topic.ownerId+'/'+r.topic.topicId).toLowerCase()))continue;
    check(['queue','returned'].every(k=>!(k in r)||(Array.isArray(r[k])&&!r[k].length))&&
      ['round','reply','intent'].every(k=>r[k]==null));
  }
}
async function source(root,t,createdAt){
  const base=dirname(root),{ownerId:a,topicId:b}=t;
  check(t.ownerType==='agent' && [a,b].every(s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{1,180}$/.test(s)&&!/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) && !/^sidechat_/i.test(b));
  const owner=join(base,'UserData',a),dir=join(owner,'topics',b),agent=join(base,'Agents',a);
  for(const p of [dirname(agent),agent,dirname(owner),owner,dirname(dir),dir])check((await lstat(p)).isDirectory());
  for(const [p,k] of [[join(base,'AgentGroups'),a],[join(owner,'archived-topics'),b],[join(owner,'topic-archive-intents'),b+'.json'],[join(owner,'topic-archive-tombstones'),b+'.json']]){
    const info=await stat(p);if(info)check(info.isDirectory()&&!await stat(join(p,k)));
  }
  const cfg=json(await file(join(agent,'config.json')));
  const match=r=>r.id.toLowerCase()===b.toLowerCase();
  const list=cfg.topics.filter(match);
  check(list.length===1 && list[0].id===b && Number.isSafeInteger(createdAt) && createdAt>0 && list[0].createdAt===createdAt && !list[0].isBranch && !list[0].forkFromTopicId && !list[0].parentTopicId && !(cfg.archivedTopics??[]).some(match));
  return join(dir,'history.json');
}
async function seed(stage,t){
  const reg=await openRegistry(stage),o=await openPilotOwner(stage,reg,t);
  await openHistory(join(stage,`topic-${o.agentId}-${o.topicId}`));
}
function requireImport(row){
  const m=row.imported;
  check(row.kind==='pilot'&&row.ready&&valid(m?.sha)&&isId(m.serviceId)&&Number.isSafeInteger(m.epoch)&&m.epoch>0);
}
async function exported(dir,row){
  requireImport(row);
  check(!await stat(join(dir,'pilot.lock')));
  const {topic:t,imported}=row;
  const rows=await committed(dir,t,false,imported.sha);
  const reg=parseRegistry((await file(join(dir,'registry.json'))).toString());
  const [entry]=reg.topics;
  const doc=parseHistory((await file(join(dir,`topic-${entry.agentId}-${entry.id}`,'history.json'))).toString());
  const meta=json(await file(join(dir,'pilot.json')));
  check(!doc.replacement && !doc.mailbox?.queue.length && !doc.mailbox?.returned.length && !doc.replay?.revoked &&
    (!doc.replay || doc.replay.epoch===imported.epoch) &&
    (!meta.staged||meta.staged.id===doc.admission) && doc.turns.every(t=>t.status==='completed'&&!t.files&&!t.cards&&!t.images&&!t.userRemoved) );
  const data=doc.turns.length?Buffer.from(JSON.stringify(rows)):await file(join(dir,'legacy.snapshot'));
  transcript(data,t);return data;
}
// Startup only, under the catalog lease and before CDS opens. The journal lives in
// the same atomic catalog as ownership. An unfinished journal never admits either executor.
export async function transfer({root,row,dir,request,journal,continuity,publish,checkpoint=()=>{}}){
  const {serviceId,epoch}=continuity;
  const t=row.topic,plan=journal??{action:request.action,topic:t,sha:request.sha,createdAt:request.createdAt,tx:randomUUID(),serviceId,epoch};
  check(isId(serviceId)&&Number.isSafeInteger(epoch)&&epoch>0&&plan.serviceId===serviceId&&plan.epoch===epoch);
  if(row.imported)check(row.imported.serviceId===serviceId&&row.imported.epoch===epoch);
  const {action,topic,createdAt,sha,tx}=plan;
  check(sameTopic(t,topic)&&valid(sha)&&isId(tx)&&['import','rollback'].includes(action));
  const legacy=await source(root,t,createdAt);
  const stage=join(root,'handoff-'+tx),retired=join(root,'retired-'+tx);
  if(action==='import'){
    check(row.kind==='original' && !row.imported);
    if(!journal){
      check(!await stat(dir));
      const before=await file(legacy);check(hash(before)===sha);transcript(before,t);
      await seed(stage,t);await publish(row,plan);await checkpoint('prepared');
    }
    const active=await stat(dir),pending=await stat(stage);
    check(active?active.isDirectory()&&!pending:pending?.isDirectory());
    if(!active){
      const snapshot=join(stage,'legacy.snapshot');
      if(await stat(legacy)){
        check(!await stat(snapshot)&&hash(await file(legacy))===sha);
        await rename(legacy,snapshot);await checkpoint('detached');
      }
      await readPrefix(stage,t,sha);
      await rename(stage,dir);await checkpoint('installed');
    }
    check(!await stat(legacy));
    const prefix=await readPrefix(dir,t,sha);
    check((await committed(dir,t,true,sha)).length===prefix.length);
    return {topic:t,kind:'pilot',ready:true,imported:{sha,createdAt,serviceId,epoch}};
  }
  check(row.kind==='pilot'&&row.ready&&row.imported?.createdAt===createdAt);
  if(!journal){
    check(!await stat(legacy));
    const bytes=await exported(dir,row);check(hash(bytes)===sha);
    await writeFile(stage,bytes,{flag:'wx',mode:0o600,flush:true});
    await publish(row,plan);await checkpoint('prepared');
  }
  const active=await stat(dir),saved=await stat(retired);
  check(active?active.isDirectory()&&!saved:saved?.isDirectory());
  check(hash(await exported(active?dir:retired,row))===sha);
  if(active){check(!await stat(legacy));await rename(dir,retired);await checkpoint('detached');}
  if(await stat(stage)){
    check(!await stat(legacy)&&hash(await file(stage))===sha);
    await rename(stage,legacy);await checkpoint('installed');
  }
  check(hash(await file(legacy))===sha);
  return {topic:t,kind:'original',ready:false};
}
export async function checkImported(root,dir,row){
  requireImport(row);
  const p=await source(root,row.topic,row.imported.createdAt);
  check(!await stat(p));
  await readPrefix(dir,row.topic,row.imported.sha);
}
