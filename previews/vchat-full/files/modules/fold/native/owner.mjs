import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, lstat, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { link } from 'node:fs/promises';
import { isId, isText } from '../runtime/history.mjs';

// Compatibility defaults for S1–7 test fixtures only.
export const topic = Object.freeze({ ownerType: 'agent', ownerId: 'SequenceAgentA', topicId: 'a-two' });
export function sameTopic(a,b) {
  return a?.ownerType === 'agent' && b?.ownerType === 'agent' && a.ownerId === b.ownerId && a.topicId === b.topicId;
}
export function classify(value) {
  if (value?.ownerType !== 'agent' || value.ownerId !== topic.ownerId) return 'denied';
  if (value.topicId === topic.topicId) return 'pilot';
  return value.topicId === 'a-one' ? 'original' : 'denied';
}
const digest = text => createHash('sha256').update(text).digest('hex');
const validId = id => typeof id === 'string' && /^msg_[a-zA-Z0-9_-]{1,120}$/.test(id);
const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k));
const fingerprint=(user,files)=>files?digest(JSON.stringify([user,files])):digest(user);
export function validSubmit(body,withFiles=false) {
  const m = body?.message;
  return only(body, ['topic','message','trigger','receipt']) && body.trigger === 'reply' &&
    (body.receipt === undefined || (only(body.receipt, ['key','fingerprint']) && isId(body.receipt.key) &&
      typeof body.receipt.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(body.receipt.fingerprint))) &&
    only(m, ['id','timestamp','role','name','attachments','content']) && validId(m.id) && m.role === 'user' &&
    Number.isSafeInteger(m.timestamp) && m.timestamp > 0 && typeof m.name === 'string' && m.name.length <= 128 &&
    Array.isArray(m.attachments) && (!m.attachments.length || (withFiles && m.attachments.length<=8)) &&
    (isText(m.content) || (m.content==='' && m.attachments.length>0)) && m.content.length<=16384;
}

// The fixture host supplies a dedicated directory. An abandoned lease must be
// inspected, never stolen or treated as a reason to dispatch via another core.
export async function lease(root) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw Error('INVALID_ROOT');
  const file = join(root, 'pilot.lock');
  const id=randomUUID(), temp=join(root,'lease-'+id+'.tmp');
  const token=JSON.stringify({pid:process.pid,host:hostname(),id});
  async function read() {
    const stat=await lstat(file);
    if (!stat.isFile() || stat.size>1024) throw Error('INVALID_LOCK');
    return readFile(file,'utf8');
  }
  function dead(raw) {
    const lock=JSON.parse(raw);
    const legacy=typeof lock==='number'; // S1–11 isolated local fixture only
    const pid=legacy ? lock : lock?.pid;
    if (!Number.isSafeInteger(pid) || pid<1 || pid>2147483647 ||
        (!legacy && (lock.host!==hostname() || !isId(lock.id)))) throw Error('INVALID_LOCK');
    try {process.kill(pid,0);return false;}
    catch (error) {if (error.code==='ESRCH') return true;throw error;}
  }
  await writeFile(temp,token,{flag:'wx',mode:0o600,flush:true});
  try {
    try {await link(temp,file);}
    catch (error) {
      if (error.code!=='EEXIST') throw error;
      const prior=await read();
      if (!dead(prior)) throw error;
      // Short-lived kernel-backed exclusion for competing stale-lock reapers.
      // No daemon, timeouts or lock deletion based on age. Normal opens never use SQLite.
      const guard=join(root,'lease.guard');
      try {if (!(await lstat(guard)).isFile()) throw Error('INVALID_GUARD');}
      catch (e) {if (e.code!=='ENOENT') throw e;}
      const {DatabaseSync}=await import('node:sqlite');
      const db=new DatabaseSync(guard);
      try {
        db.exec('BEGIN EXCLUSIVE');
        if (await read()!==prior || !dead(prior)) throw error;
        await unlink(file);
        await link(temp,file); // another normal opener may win; EEXIST is final
      } finally {db.close();}
    }
  } finally {await unlink(temp);}
  let released=false;
  return async()=>{
    if (released || await read()!==token) throw Error('LOCK_CHANGED');
    await unlink(file);
    released=true;
  };
}

export function intentIndex(doc) {
  const byId = new Map(), byRequest = new Map(), byDispatch = new Map();
  function index(row) {
    if (!(row.delivery ? typeof row.id==='string'&&/^[a-zA-Z0-9_-]{1,120}$/.test(row.id) : validId(row.id)) || !isId(row.requestId) || !Number.isSafeInteger(row.at) || !Number.isSafeInteger(row.timestamp) ||
        typeof row.name !== 'string' || !/^[0-9a-f]{64}$/.test(row.hash) || byId.has(row.id) || byRequest.has(row.requestId)) throw Error('INVALID_INTENT');
    if (row.delivery!==undefined) {
      const d=row.delivery;
      if(!d || !only(d.source,['role','agentId','_metadata']) || typeof d.prompt!=='string'||d.prompt.length>4096|| !['user','assistant'].includes(d.source?.role) || !['none','reply'].includes(d.trigger) ||
         ![d.key,d.seal].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)) || byDispatch.has(d.key)) throw Error('INVALID_INTENT');
      byDispatch.set(d.key,row);
    }
    byId.set(row.id, row);
    byRequest.set(row.requestId, row);
  }
  doc.intents.forEach(index);
  function identity(turn) {
    const item = byRequest.get(turn.requestId);
    if (!item || !!item.delivery!==!!turn.background || (turn.background && turn.background!==true) || item.notAdmitted || item.hash !== (turn.sourceHash ?? fingerprint(turn.user,turn.files))) throw Error('IDENTITY_MISMATCH');
    if (!turn.userRemoved && item.filesHash!==(turn.files ? digest(JSON.stringify(turn.files)) : undefined)) throw Error('IDENTITY_MISMATCH');
    return item;
  }
  return {identity,index,byId,byDispatch};
}

export async function openPilotOwner(root, registry, binding = topic) {
  const file = join(root, 'pilot.json');
  const creating = registry.listAgents().length === 0;
  const store = async value => {
    const tmp = file + '.' + randomUUID();
    await writeFile(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
    await rename(tmp, file);
  };
  let doc;
  if (creating) {
    try { await lstat(file); throw Error('LOST_REGISTRY'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const agent = await registry.createAgent('Synthetic');
    const row = await registry.createTopic(agent.id, 'Pilot');
    if (!row.scope) throw Error('INVALID_SCOPE');
    doc = { scope: row.scope, topic:binding, intents: [] };
    await store(doc);
  } else {
    if (!(await lstat(file)).isFile()) throw Error('INVALID_INDEX');
    doc = JSON.parse(await readFile(file, 'utf8'));
  }
  const [agentId, topicId] = String(doc.scope).split(':');
  if (!isId(agentId) || !isId(topicId) || registry.select(agentId, topicId).scope !== doc.scope ||
      !sameTopic(doc.topic,binding) || !Array.isArray(doc.intents)) throw Error('INVALID_OWNER');
  if (!creating) {
    const dir = join(root, `topic-${agentId}-${topicId}`);
    if (!(await lstat(dir)).isDirectory() || !(await lstat(join(dir,'history.json'))).isFile()) throw Error('LOST_HISTORY');
  }
  const {identity,index,byId,byDispatch}=intentIndex(doc);
  // One durable outstanding reservation. Compare only against the history transaction
  // marker, never infer non-admission from a deleted message or an empty queue.
  async function reconcile(admission,turns,box) {
    if (doc.staged===undefined) return;
    const last=doc.intents.at(-1), pending=doc.staged;
    if (!last || pending?.id!==last.requestId || last.notAdmitted ||
        !(pending.before===null || isId(pending.before)) || pending.before===last.requestId) throw Error('INVALID_INTENT');
    if (admission===last.requestId) return; // cleared by the next reservation, no extra write
    const present=e=>e.requestId===last.requestId;
    if (admission!==pending.before || turns.some(present) || box.queue.some(present) || box.returned.some(present)) throw Error('ADMISSION_CONFLICT');
    const next={...doc,staged:undefined,intents:[...doc.intents.slice(0,-1),{...last,notAdmitted:true}]};
    await store(next);
    last.notAdmitted=true;
    doc.staged=undefined;
  }
  // Called only by the single admission lane. Never reissue an orphan intent.
  async function reserveIntent({message, receipt, files, delivery}, snapshot, waiting, admission) {
    await reconcile(admission,snapshot.turns,waiting);
    const old = byId.get(message.id) ?? (delivery && byDispatch.get(delivery.key));
    if (old && (old.delivery?.seal!==delivery?.seal || old.id!==message.id)) return {error:'CONFLICT'};
    if (old) {
      if (!!old.filesHash!==!!files || old.hash !== fingerprint(message.content,files) || (receipt && (receipt.key !== old.requestId || receipt.fingerprint !== old.hash))) return { error: 'CONFLICT' };
      if (old.notAdmitted) return {error:'NOT_ADMITTED'};
      if (waiting?.queue.some(e => e.requestId === old.requestId)) return { item:old, replayed:true, queued:true };
      if (!snapshot.turns.some(t => t.requestId === old.requestId)) return { error: 'UNRESOLVED' };
      return { item: old, replayed: true };
    }
    if (receipt) return { error: 'UNKNOWN_RECEIPT' };
    if (snapshot.live?.phase === 'unsaved') return { error:'UNSAVED' };
    if (waiting?.queue.length >= 100) return { error:'QUEUE_FULL' };
    const item = { id: message.id, requestId: randomUUID(), at: Date.now(), timestamp: message.timestamp,
      ...(delivery?{delivery}:{}),name: message.name, hash: fingerprint(message.content,files), ...(files?{filesHash:digest(JSON.stringify(files))}:{}), revision: snapshot.revision };
    const next = { ...doc, staged:{id:item.requestId,before:admission}, intents: [...doc.intents, item] };
    await store(next);
    doc = next;
    index(item);
    return { item, replayed: false };
  }
  return { agentId, topicId, identity, reserveIntent, reconcile, hasIntent:id=>byId.has(id), isDelivery:id=>!!byId.get(id)?.delivery };
}
