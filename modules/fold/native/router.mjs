import {join} from 'node:path';
import {transfer,checkImported,rustFence} from './transfer.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {lstat, readFile, readdir, rename, writeFile} from 'node:fs/promises';
import {lease,openPilotOwner} from './owner.mjs';
import {openRegistry} from '../runtime/registry.mjs';
import {openHistory} from '../runtime/history.mjs';
import {committed} from './committed.mjs';
import {openNativeHost, mainFrameGuard} from './host.mjs';

const deny = () => ({success:false,error:'FOLD_ROUTE_DENIED'});
const valid = s => typeof s==='string' && /^[A-Za-z0-9_-]{1,180}$/.test(s);
const key = t => t?.ownerType==='agent' && valid(t.ownerId) && valid(t.topicId)
  ? JSON.stringify(['agent',t.ownerId,t.topicId]) : null;
const agentTopic = (ownerId,topicId) => ({ownerType:'agent',ownerId,topicId});
const fromScope = s => ({ownerType:s?.itemType ?? 'agent',ownerId:s?.itemId,topicId:s?.topicId});
const digest = s => createHash('sha256').update(s).digest('hex');

// Under the catalog lease only the rename itself may be retried. A failed
// publish cannot be followed by an overwrite of an unexpected new owner.
export async function publishCatalog(file, before, next, move=rename, platform=process.platform) {
  const temp=file+'.'+randomUUID();
  await writeFile(temp,next,{flag:'wx',mode:0o600,flush:true});
  const read=async path=>{
    if(!(await lstat(path)).isFile()) throw Error('CATALOG_CONFLICT');
    return readFile(path,'utf8');
  };
  for(let attempt=0;;attempt++) {
    const current=await read(file).catch(error=>{
      if(error.code==='ENOENT') return undefined;
      throw error;
    });
    if(current!==before || (attempt && await read(temp)!==next)) throw Error('CATALOG_CONFLICT');
    try { await move(temp,file); return; }
    catch(error) {
      if(platform!=='win32' || attempt>=4 || !['EPERM','EBUSY'].includes(error.code)) throw error;
      await new Promise(resolve=>setTimeout(resolve,10*(2**attempt)));
    }
  }
}

// Only a main-process fixture decides which existing topics are legacy. Never
// infer a routing change from an empty history, a label, or a renderer command.
export async function openRouter({root,initial,getWindow,url,verifyCreation,groups=[],handoff,checkpoint,...options}) {
  const unlock=await lease(root);
  const routes=new Map(), aliases=new Set(), sessions=new Map(), opening=new Map();
  const file=join(root,'routes.json');
  const generations=new Map();
  const groupKeys=new Set(),groupOwners=new Set(),groupAliases=new Set();
  const groupKey=t=>t?.ownerType==='group'&&valid(t.ownerId)&&valid(t.topicId)?JSON.stringify([t.ownerId,t.topicId]):null;
  let onActivity;
  const pin=options.product || undefined;
  const version=pin ? 3 : options.settings ? 2 : 1; // Do not reopen a settings catalog as a fixed fixture.
  let closing=false,closed=false,initialize,writing=Promise.resolve();
  const trusted=mainFrameGuard(getWindow,url);
  let watched; // Single native main window. Update its activity list even on a different Fold topic.
  function entry(t,kind,ready=false,createdAt) {
    if(pin?.daily && kind==='original') throw Error('INVALID_DAILY_PROFILE');
    const id=key(t);
    if (!id || groupOwners.has(t.ownerId.toLowerCase()) || !['original','pilot','creating'].includes(kind) || aliases.has(id.toLowerCase())) throw Error('INVALID_ROUTE');
    if (kind==='creating') {
      if (ready || !Number.isSafeInteger(createdAt) || createdAt<1) throw Error('INVALID_INTENT');
      return Object.freeze({topic:Object.freeze(agentTopic(t.ownerId,t.topicId)),kind,ready:false,createdAt});
    }
    if (typeof ready!=='boolean' || (kind==='original' && ready)) throw Error('INVALID_ROUTE');
    return Object.freeze({topic:Object.freeze(agentTopic(t.ownerId,t.topicId)),kind,ready});
  }
  function add(row) {
    const id=key(row.topic); routes.set(id,row); aliases.add(id.toLowerCase());
  }
  let catalogImage;
  async function persist(rows,transferIntent) {
    const next=JSON.stringify({version,pin,rows,transferIntent});
    await publishCatalog(file,catalogImage,next);
    catalogImage=next;
  }
  try {
    if(pin?.daily && groups.length) throw Error('INVALID_DAILY_PROFILE');
    for(const g of groups){
      const k=groupKey(g);
      if(!k||groupAliases.has(k.toLowerCase())) throw Error('INVALID_GROUP');
      groupAliases.add(k.toLowerCase());groupKeys.add(k);groupOwners.add(g.ownerId.toLowerCase());
    }
    let names=await readdir(root), journal, advance=false;
    const stamp=join(root,'catalog.created');
    if (names.includes('routes.json')) {
      if (!(await lstat(file)).isFile()) throw Error('INVALID_CATALOG');
      catalogImage=await readFile(file,'utf8');
      const doc=JSON.parse(catalogImage);
      if(doc.version!==version || !Array.isArray(doc.rows)) throw Error('INVALID_CATALOG');
      if(options.product && (doc.transferIntent!==undefined || doc.rows.some(row=>row?.imported!==undefined))) throw Error('HANDOFF_DENIED');
      if (pin) {
        const old=doc.pin;
        if (!old || old.daily!==pin.daily || old.experience!==pin.experience || old.helium!==pin.helium || old.profileId!==pin.profileId || old.serviceId!==pin.serviceId ||
            !Number.isSafeInteger(old.epoch) || old.epoch<1 || old.epoch>pin.epoch ||
            typeof old.stamp!=='string' || !/^[0-9a-f]{64}$/.test(old.stamp) ||
            (old.epoch===pin.epoch && old.stamp!==pin.stamp)) throw Error('FOLD_POLICY_CONFLICT');
        advance=old.epoch<pin.epoch;
      } else if (doc.pin!==undefined) throw Error('INVALID_CATALOG');
      journal=doc.transferIntent;
      for(const row of doc.rows) {
        if(typeof row?.ready!=='boolean') throw Error('INVALID_CATALOG');
        const parsed=entry(row.topic,row.kind,row.ready,row.createdAt);
        if (row.imported!==undefined && (!row.imported || !parsed.ready)) throw Error('INVALID_CATALOG');
        add(row.imported ? Object.freeze({...parsed,imported:Object.freeze(row.imported)}) : parsed);
      }
    } else {
      if (names.some(n=>n!=='pilot.lock' && n!=='lease.guard' && !/^lease-[0-9a-f-]{36}\.tmp$/.test(n))) throw Error('LOST_CATALOG');
      for(const t of await initial()) add(entry(t,'original'));
      await persist([...routes.values()]);
    }
    if (!names.includes('catalog.created')) await writeFile(stamp,'v1',{flag:'wx',mode:0o600,flush:true});
    const folders=new Set(names.filter(n=>n.startsWith('scope-')));
    const pending=journal??handoff;
    if(journal!==undefined && (!journal || (handoff && ['action','createdAt','sha'].some(k=>handoff[k]!==journal[k])) || (handoff && key(handoff.topic)!==key(journal.topic)))) throw Error('HANDOFF_CONFLICT');
    const protectedTopics=[...routes.values()].filter(r=>r.kind==='pilot').map(r=>r.topic);
    if(pending){
      if(!key(pending.topic))throw Error('HANDOFF_DENIED');
      protectedTopics.push(pending.topic);
    }
    await rustFence(root,protectedTopics);
    const known=new Set(protectedTopics.map(t=>'scope-'+digest(key(t))));
    for(const name of folders) if(!known.has(name)) throw Error('ORPHAN_SCOPE');
    if(pending){
      const id=key(pending.topic),row=routes.get(id);
      if(!row || !options.continuity?.enabled) throw Error('HANDOFF_DENIED');
      const name='scope-'+digest(id),dir=join(root,name);
      const publish=(next,plan)=>persist([...routes.values()].map(r=>r===row?next:r),plan);
      const next=Object.freeze(await transfer({root,row,dir,request:handoff,journal,continuity:options.continuity,publish,checkpoint}));
      await publish(next);routes.set(id,next);
      if(next.ready) folders.add(name);else folders.delete(name);
    }
    for(const [id,r] of routes) if(r.kind==='pilot') {
      const name='scope-'+digest(id);
      if (!folders.delete(name) && r.ready) throw Error('LOST_SCOPE');
      if(r.imported) await checkImported(root,join(root,name),r);
      else if(r.ready){
        try{await lstat(join(root,name,'legacy.snapshot'));throw Error('MISSING_IMPORT_PIN');}
        catch(e){if(e.code!=='ENOENT')throw e;}
      }
    }
    if(folders.size) throw Error('ORPHAN_SCOPE');
    if(advance) await persist([...routes.values()]);
    for (const row of [...routes.values()]) if (row.kind==='creating') await reconcile(row,false);
  } catch(error) {await unlock();throw error;}
  const classify=t=>{if(groupKeys.has(groupKey(t))) return 'original';const kind=routes.get(key(t))?.kind;return !kind || kind==='creating'?'denied':kind;};
  const reserved=(topicId,ownerId)=>classify(agentTopic(ownerId,topicId))!=='original';
  function owned(scope) {
    const t=fromScope(scope);
    if (t.ownerType!=='agent') {
      if(t.ownerType!=='group'||!groupKey(t)) throw Error('INVALID_GROUP');
      const physical=key(agentTopic(t.ownerId,t.topicId));
      if (physical && aliases.has(physical.toLowerCase())) throw Error('SCOPE_COLLISION');
      return false;
    }
    const type=classify(t);
    if(type==='denied') throw Error('UNKNOWN_AGENT_TOPIC');
    return type==='pilot';
  }
  // Durable reservation precedes native config. Unknown or inconsistent storage never falls back.
  async function reconcile(row,required) {
    if (!verifyCreation) throw Error('NO_CREATION_VERIFIER');
    const ok=await verifyCreation(row.topic,row.createdAt);
    if (!ok && required) throw Error('MISSING_CREATION');
    const id=key(row.topic), rows=[...routes.values()].filter(r=>r!==row);
    const next=Object.freeze({topic:row.topic,kind:'pilot',ready:false});
    if (ok) rows.push(next);
    await persist(rows);
    if (ok) routes.set(id,next);
    else {routes.delete(id);aliases.delete(id.toLowerCase());}
    return row.topic;
  }
  function reserveCreation(ownerId,topicId,at) {
    return write(async()=>{
      if (closing || !verifyCreation) throw Error('UNAVAILABLE_SCOPE');
      const row=entry(agentTopic(ownerId,topicId),'creating',false,at);
      if (await verifyCreation(row.topic,at)) throw Error('DUPLICATE_TOPIC');
      await persist([...routes.values(),row]);
      add(row);
    });
  }
  function write(job) {
    const task=writing.then(job);
    writing=task.then(()=>undefined,()=>undefined);
    return task;
  }
  function enroll(ownerId,topicId) {
    return write(async()=>{
      if(closing) throw Error('CLOSING');
      const t=agentTopic(ownerId,topicId);
      const pending=routes.get(key(t));
      if (pending?.kind==='creating') return reconcile(pending,true);
      if (verifyCreation) throw Error('NO_CREATION_INTENT');
      const row=entry(t,'pilot');
      await persist([...routes.values(),row]);
      add(row);
      return row.topic;
    });
  }
  // Pin the entire operation, including the gap between opening and using a host.
  // Only v3 product sessions can be retired: trial sessions may carry next-turn Ink.
  const borrowers=new Map(), retiring=new Map();
  async function use(t,fn) {
    const id=key(t);
    borrowers.set(id,(borrowers.get(id)??0)+1);
    try {
      if(retiring.has(id)) await retiring.get(id);
      const host=await acquire(t);
      if(closing) throw Error('UNAVAILABLE_SCOPE');
      if(pin){sessions.delete(id);sessions.set(id,host);}
      return await fn(host);
    } finally {
      const left=borrowers.get(id)-1;
      if(left) borrowers.set(id,left); else borrowers.delete(id);
      if(pin&&!closing&&sessions.size-retiring.size>8) trimIdle();
    }
  }
  function trimIdle(){
    for(const [id,h] of sessions){
      if(sessions.size-retiring.size<=8) break;
      if(id===watched||borrowers.has(id)||retiring.has(id)||opening.has(id)||!h.reclaimable) continue;
      const job=h.drain().then(ok=>{if(ok)sessions.delete(id);},error=>{
        // Keep ownership on failure; the existing explicit shutdown will retry.
        console.error('[Fold] idle release failed',error.code??'UNAVAILABLE');
      }).finally(()=>retiring.delete(id));
      retiring.set(id,job);
    }
  }
  function acquire(t) {
    const id=key(t),row=routes.get(id);
    if (closing || row?.kind!=='pilot') throw Error('UNAVAILABLE_SCOPE');
    if(sessions.has(id)) return sessions.get(id);
    if(!opening.has(id)) {
      const dir=join(root,'scope-'+digest(id));
      const work=(async()=>{
        if (!row.ready) {
          let absent=false;
          try {if (!(await lstat(dir)).isDirectory()) throw Error('INVALID_SCOPE');}
          catch (error) {if (error.code!=='ENOENT') throw error; absent=true;}
          if (absent) {
            const stage=join(root,'provision-'+randomUUID());
            const registry=await openRegistry(stage);
            const owner=await openPilotOwner(stage,registry,row.topic);
            await openHistory(join(stage,`topic-${owner.agentId}-${owner.topicId}`));
            await rename(stage,dir);
          } else if ((await committed(dir,row.topic,true)).length) throw Error('UNPUBLISHED_HISTORY');
        }
        if(row.ready) {
          if (!(await lstat(dir)).isDirectory() || !(await lstat(join(dir,'pilot.json'))).isFile() ||
              !(await lstat(join(dir,'registry.json'))).isFile()) throw Error('LOST_SCOPE');
        }
        const changed=(event)=>{
          generations.set(id,Symbol());
          if (event && watched && watched!==id) sessions.get(watched)?.activityChanged();
          if (event && onActivity && !event.replacing && sessions.has(id)) onActivity(row.topic,sessions.get(id).readRows());
        };
        const host=await openNativeHost({...options,root:dir,url,getWindow,binding:row.topic,changed,prefixPin:row.imported?.sha});
        try {
          if(initialize) await initialize(host,dir);
          if(!row.ready) await write(async()=>{
            const ready=Object.freeze({...row,ready:true});
            await persist([...routes.values()].map(r=>r===row?ready:r));
            routes.set(id,ready);
          });
          sessions.set(id,host);
          generations.set(id,Symbol());
          return host;
        } catch(error) {await host.drain();throw error;}
      })().finally(()=>opening.delete(id));
      opening.set(id,work);
    }
    return opening.get(id);
  }
  const activity=()=>[...sessions.values()].filter(s=>s.active).map(s=>({topic:s.topic,id:s.active}));
  const interrupts=new Map();
  function watchFlow(t,fn){const id=key(t);if(interrupts.has(id))throw Error('FLOW_EXISTS'); interrupts.set(id,fn);return ()=>{if(interrupts.get(id)===fn)interrupts.delete(id)}}
  const route=async (event,name,body,original)=>{
    if(!trusted(event)||closing) return deny();
    const kind=classify(body?.topic);
    if(kind==='original') return original(name,body);
    if(kind!=='pilot') return deny();
    const releaseFlow=name==='submit' && body.message?.role==='user' ? interrupts.get(key(body.topic))?.() : undefined;
    try {
    if((name==='fold-compact'||name==='fold-retry-save' || name==='fold-retry-now') && (watched!==key(body.topic) || !sessions.has(watched))) return deny();
    return await use(body.topic,host=>{
      if(closing || !trusted(event)) return deny();
      if ((name==='fold-compact'||name==='fold-review' || name==='fold-retry-save' || name==='fold-retry-now') && watched!==key(body.topic)) return deny();
      return host.route(event,name,body,deny);
    });
    } finally { if(typeof releaseFlow==='function')releaseFlow(); }
  };
  let dailyDrain;
  async function view(event,cursor,ack,t) {
    if(!trusted(event)||classify(t)!=='pilot') return deny();
    // A closed reply permanently detaches the renderer. A pending final write
    // can still fail, so keep its cursor until the daily drain actually resolves.
    while(dailyDrain) {
      await dailyDrain.promise;
      if(!trusted(event)||classify(t)!=='pilot') return deny();
    }
    if(closing) return {success:true,closed:true};
    if(cursor!==undefined && !sessions.has(key(t))) return deny();
    if(cursor===undefined) watched=key(t);
    const value=await use(t,h=>h.view(event,cursor,ack));
    if(value.frame) value.frame.activity=activity();
    return value;
  }
  async function drain() {
    if(closed) return true;
    if(closing || [...sessions.values()].some(h=>h.unsaved)) return false;
    closing=true;
    if(pin?.daily) dailyDrain=Promise.withResolvers();
    try {
      await writing;
      await Promise.allSettled([...opening.values(),...retiring.values()]);
      for(const [id,h] of sessions) {
        if(!await h.drain()) return false;
        sessions.delete(id);
      }
      await unlock();closed=true;return true;
    } finally {
      closing=closed;
      dailyDrain?.resolve();
      dailyDrain=undefined;
    }
  }
  async function inspectRows(scope,includeMailbox=false,probe) {
    const id=key(fromScope(scope)), row=routes.get(id);
    if (closing || row?.kind!=='pilot') throw Error('UNAVAILABLE_SCOPE');
    if (!row.ready) return [];
    return committed(join(root,'scope-'+digest(id)),row.topic,includeMailbox,row.imported?.sha,probe,pin?.desktop===true);
  }
  async function deliver(input,flowSignal,onRun) {
    const body=structuredClone(input);
    if (closing || classify(body?.topic)!=='pilot') return deny();
    return use(body.topic,host=>host.deliver(body,flowSignal,onRun));
  }
  // Product routing never imports or hands off an original topic while running.
  const originalCount=[...routes.values()].filter(r=>r.kind==='original').length;
  return {watchFlow,dailyOnly:pin?.daily===true,productMode:!!pin,deliver:pin?deliver:undefined,classify,owned,reserved,route,view,drain,trusted,enroll,activity,inspectRows,
    allowOriginalAux:t=>classify(t)==='original',
    allowArchive(scope){
      const t=fromScope(scope);
      if(t.ownerType==='agent') return classify(t)==='original';
      return classify(t)==='original'&&!owned(scope);
    },
    clearWatch:()=>{watched=undefined;},
    reserveCreation, observeActivity:fn=>{onActivity=fn;},
    generation:t=>generations.get(key(t)),
    committedTopicCount:()=>routes.size-originalCount,
    pilotTopics:()=>[...routes.values()].filter(r=>r.kind==='pilot').map(r=>r.topic),
    registerFile: options.settings && (async (ownerId,topicId,record)=>{
      const topic=agentTopic(ownerId,topicId);
      if (closing || classify(topic)!=='pilot') return false;
      return use(topic,h=>h.registerFile(record));
    }),
    setInitializer(fn) {
      if(initialize || opening.size || sessions.size) throw Error('LATE_BINDING');
      initialize=fn;
    },
    async revokeContinuity(t) { return use(t,h=>h.revokeContinuity()); },
    hasOwner:id=>[...routes.values()].some(r=>r.topic.ownerId===id),
    hasAgent:id=>[...routes.values()].some(r=>r.kind==='pilot' && r.topic.ownerId.toLowerCase()===String(id).toLowerCase()),
    readRows:scope=>use(fromScope(scope),h=>h.readRows()),
    replaceRows:(expected,next,scope)=>use(fromScope(scope),h=>h.replaceRows(expected,next)),
    async verifyDraft(event,receipt){
      if(!trusted(event)||classify(receipt?.topic)!=='pilot') return false;
      return use(receipt.topic,h=>h.verifyDraft(event,receipt));
    },
    isReplying:(id,except)=>[...sessions.values()].some(h=>h.isReplying(id,except)),
    isBusy(scope){const id=key(fromScope(scope));return opening.has(id)||!!sessions.get(id)?.busy;},
    get active(){return opening.size>0 || [...sessions.values()].some(h=>!!h.active);},
    get size(){return sessions.size;},
    get draining(){return closing;},
  };
}
