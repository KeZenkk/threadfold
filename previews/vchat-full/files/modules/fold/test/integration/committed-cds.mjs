// Run explicitly with P02B_CDS pointing at a private cargo target. No Electron or sync daemon.
import test from 'node:test';
import a from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {deployment,deploymentTopic as topic,originalTopic as old} from '../fixtures/topic-loop.mjs';
import {ChatDataServiceFacade} from '../../../services/chatDataService/index.js';
import {createCentralSyncAdapter} from '../../../../VCPDistributedServer/Plugin/VCPMobileSync/sync/central.js';
import {computeAggregatedHash,computeMessageLeafHash} from '../../../../VCPDistributedServer/Plugin/VCPMobileSync/core/hash.js';
import {canonicalizeHistory} from '../../../../VCPDistributedServer/Plugin/VCPMobileSync/sync/canonical.js';
const binaryPath=process.env.P02B_CDS;
a(binaryPath && resolve(binaryPath).startsWith(resolve('artifacts')+ (process.platform==='win32'?'\\':'/')));
const scope={itemType:'agent',itemId:topic.ownerId,topicId:topic.topicId};
const owner={ownerType:topic.ownerType,ownerId:topic.ownerId};
function state(rows) {
  return {...topic,contentHash:computeAggregatedHash(rows.map(x=>computeMessageLeafHash(x.id,x.contentHash))),
    messages:Object.fromEntries(rows.map(m=>[m.id,{messageHash:m.contentHash,updatedAt:m.updatedAt}]))};
}
function scenario(name,run) {
  test('P0-2B '+name,{timeout:35000},async t=>{
    const p=await deployment(t);let h=await p.create(),svc,c,ad;
    const file=join(p.root,'UserData',topic.ownerId,'topics',topic.topicId,'history.json');
    const start=async()=>{
      svc=new ChatDataServiceFacade({binaryPath,appDataPath:p.root,foldHost:h,notifyEnabled:false,logger:{info(){},warn:console.warn,error:console.error}});
      c=await svc.start();a(c?.foldCommittedV1);ad=createCentralSyncAdapter({chatDataService:svc});await ad.checkSyncVersion();
    };
    const api={p,file,get h(){return h},get c(){return c},get ad(){return ad},get svc(){return svc},
      async restart(){await svc.stop();h=await p.open();await start()},
      async raw(query,which=topic){return (await c.request('POST','/v1/search/messages',{...which,query})).hits.map(x=>x.message)},
      async frame(ids=[],which=topic){const [f]=await Array.fromAsync(ad.readCommittedFrames([{...which,messageIds:ids}],new AbortController().signal));a.equal(f.ok,true);return f.messages},
      async diff(s){const {results:[d]}=await ad.handleMessageDiff({topics:[s]});a(d.ok);return d},
      async data(){const [e]=await ad.pullEntities([{...topic,entityType:'topic'}]);a(e.ok);return e.data},
      async manifest(items=[]){return (await ad.handleSyncManifest({manifestType:'topic',items,targetedOwners:[owner]})).results},
      async edit(fn){const rows=await h.readRows(scope);await h.replaceRows(rows,fn(structuredClone(rows)),scope)},
      async send(text){a((await p.send(text)).success)},
    };
    try {await start();await run(api);await a.rejects(fs.stat(file),{code:'ENOENT'});}
    finally {await svc?.stop()}
  });
}
scenario('Wire 1.6 cold versions, incremental insert/update/delete and rebuild',async s=>{
  await s.send('volcanite');const [hit]=await s.raw('volcanite');a.equal(hit.contentRaw,'volcanite');a(hit.rowId>0);
  const m=await s.frame();a.equal(m.length,2);a.equal(hit.msgId,m[0].id);a.equal(m[1].timestamp,0);
  const expected=canonicalizeHistory((await s.h.inspectRows(scope)).map(x=>({...x,timestamp:x.timestamp??0})),topic.topicId).frame;
  a.deepEqual(m.map(x=>x.contentHash),expected.messages.map(x=>x.contentHash));
  a((await s.manifest()).some(x=>x.topicId===topic.topicId&&x.action==='PULL'));
  const {configHash,updatedAt}=await s.data();const first=state(m);
  a((await s.manifest([{...topic,configHash,updatedAt}])).every(x=>x.action==='SKIP'));
  const td=async()=> (await s.ad.handleTopicDiff({topics:[{...topic,configHash,contentHash:first.contentHash}]})).changedTopics;
  a.deepEqual(await td(),[]);a((await s.diff({...topic,contentHash:'',messages:{}})).pullAll);
  a.deepEqual((await s.diff(first)).pullMessageIds,[]);
  await s.send('olivine');a.deepEqual(await td(),[topic]);const added=await s.diff(first);
  const second=await s.frame();a.equal(second.length,4);a.deepEqual(added.pullMessageIds,second.slice(2).map(x=>x.id).sort());
  a.deepEqual(await s.frame(added.pullMessageIds),second.slice(2));
  await s.edit(rows=>{rows[0].content='pyroxene';rows[0].updatedAt=Date.now();return rows});
  a.deepEqual((await s.diff(state(second))).pullMessageIds,[hit.msgId]);a.deepEqual(await s.raw('volcanite'),[]);a.equal((await s.raw('pyroxene')).length,1);
  const before=await s.frame();await s.edit(rows=>rows.slice(1));const deleted=await s.diff(state(before));
  a.deepEqual(deleted.deleteMessages.map(d=>d.msgId),[hit.msgId]);a.deepEqual(deleted.pushMessageIds,[]);
  await s.c.rebuildSearchIndex();a.deepEqual(await s.raw('pyroxene'),[]);const final=await s.frame();
  await s.restart();a.equal(s.h.size,0);a.deepEqual(await s.frame(),final);a.equal(s.h.size,0);
  a.equal((await s.raw('olivine')).length,1);a.equal(s.p.requests.length,2);
  const db=new DatabaseSync(join(s.p.root,'databases/chat_data.sqlite3'),{readOnly:true});
  try{const row=db.prepare('SELECT content_revision,indexed_revision,content_hash FROM topics WHERE topic_id=?').get(topic.topicId);a.equal(row.content_revision,row.indexed_revision);a.equal(row.content_hash,state(final).contentHash)}finally{db.close()}
});
scenario('mixed original and Fold, write barriers, corrupt source never returns stale match',async s=>{
  const folder=join(s.p.root,'UserData',old.ownerId,'topics',old.topicId);await fs.mkdir(folder,{recursive:true});
  const history=join(folder,'history.json'),bytes=JSON.stringify([{id:'legacy',timestamp:3,role:'user',content:'oldneedle'}]);await fs.writeFile(history,bytes);
  await s.send('newneedle');await s.ad.reconcile();a.equal((await s.raw('oldneedle',old)).length,1);a.equal((await s.raw('newneedle')).length,1);
  const frames=await Array.fromAsync(s.ad.readCommittedFrames([old,topic].map(x=>({...x,messageIds:[]})),new AbortController().signal));a.deepEqual(frames.map(x=>x.messages.length),[1,2]);
  for(const op of ['messages/push','messages/push-batch','entities/delete','owners/reconcile','avatars/commit'])await a.rejects(s.c.request('POST','/v3/sync/'+op,{}),/FOLD_SYNC_READ_ONLY/);
  await fs.mkdir(join(s.file,'..'),{recursive:true});await fs.writeFile(s.file,bytes);
  await a.rejects(s.raw('newneedle'));await a.rejects(s.manifest());a.equal(await fs.readFile(s.file,'utf8'),bytes);await fs.unlink(s.file);
  const inspect=s.h.inspectRows;s.h.inspectRows=async()=>{throw Error('corrupt')};await a.rejects(s.raw('newneedle'));await a.rejects(s.manifest());s.h.inspectRows=inspect;
  a.equal((await s.raw('newneedle')).length,1);a.equal(await fs.readFile(history,'utf8'),bytes);
});
scenario('queued bodies stay private and parallel reads cannot mix replies',async s=>{
  await s.send('stableword');const release=s.p.block();const post=content=>s.h.route({sender:s.p.wc,senderFrame:s.p.wc.mainFrame},'submit',{topic,trigger:'reply',message:{role:'user',id:'msg_'+crypto.randomUUID(),name:'Local',timestamp:Date.now(),attachments:[],content}},()=>a.fail());
  try{a((await post('busy')).success);a((await post('unpublished')).success);
    const [rows,hits,visible]=await Promise.all([s.frame(),s.raw('unpublished'),s.raw('stableword')]);a(!JSON.stringify(rows).includes('unpublished'));a.deepEqual(hits,[]);a.equal(visible.length,1);
  }finally{release()}
});

scenario('unchanged topics do not retransmit bodies and only changed topic crosses the pipe',async s=>{
  await s.send('syntheticprivatedata');
  const peer={...topic,topicId:'neighbor'};
  await s.h.reserveCreation(peer.ownerId,peer.topicId,3);s.p.agent.topics.push({id:peer.topicId,createdAt:3});
  await s.p.write(s.p.agentPath,s.p.agent);await s.h.enroll(peer.ownerId,peer.topicId);
  const r=await s.h.route({sender:s.p.wc,senderFrame:s.p.wc.mainFrame},'submit',{topic:peer,trigger:'reply',message:{role:'user',id:'msg_peer',name:'Local',timestamp:Date.now(),attachments:[],content:'secondprivateword'}},()=>a.fail());a(r.success);
  for(let i=0;i<100&&s.h.active;i++)await new Promise(resolve=>setTimeout(resolve,20));a(!s.h.active);
  const input=s.svc.lifecycle.process.stdin,orig=input.write;let wire='';input.write=function(chunk,...rest){wire+=String(chunk);return orig.call(this,chunk,...rest)};
  await s.manifest();a(wire.includes('secondprivateword')&&wire.includes('syntheticprivatedata'));wire='';
  a.equal((await s.frame()).length,2);a(!wire.includes('secondprivateword')&&!wire.includes('syntheticprivatedata'),'unchanged history resent');
  wire='';await s.send('nextword');a.equal((await s.raw('nextword')).length,1);a(wire.includes('nextword'));a(!wire.includes('secondprivateword'));
  await s.restart();a.equal((await s.raw('secondprivateword',peer)).length,1);
});
scenario('lost registry, changed scope and stale topic config do not serve cached data',async s=>{
  await s.send('amberstone');a.equal((await s.raw('amberstone')).length,1);
  const dir=join(s.p.root,'fold-routes'),file=join(dir,'routes.json'),doc=await fs.readFile(file);
  try{await fs.unlink(file);await a.rejects(s.raw('amberstone'));await a.rejects(s.manifest())}finally{await fs.writeFile(file,doc)}
  const {configHash}=await s.data();await a.rejects(s.ad.handleTopicDiff({topics:[{...topic,configHash:'a'.repeat(64),contentHash:''}]}));
  a.equal((await s.data()).configHash,configHash);
  await a.rejects(s.frame([],{...topic,ownerId:topic.ownerId.toUpperCase()}));
  a.equal((await s.raw('amberstone')).length,1);
});
scenario('owner manifest and actual NDJSON; peer ahead must never apply changes',async s=>{
  await s.send('石英 peridot');const local=await s.h.inspectRows(scope);
  const own=await s.ad.handleSyncManifest({manifestType:'owner',items:[]});a(own.results.some(x=>x.ownerId===topic.ownerId&&x.action==='PULL'));
  const {EventEmitter}=await import('node:events');const parts=[],res=Object.assign(new EventEmitter(),{setHeader(){},flushHeaders(){},write(v){parts.push(String(v));return true},end(){this.emit('finish')}});
  await s.ad.pullMessagesStreamRaw([{...topic,messageIds:[]}],res);
  const frame=JSON.parse(parts.join('').trim());a(frame.ok);a.deepEqual(frame.messages.map(m=>m.id),local.map(m=>m.id));
  const peer=state(frame.messages);peer.contentHash='';peer.messages[local[0].id]={messageHash:'c'.repeat(64),updatedAt:Date.now()+100000};
  const delta=await s.diff(peer);a.deepEqual(delta.pushMessageIds,[local[0].id]);
  await a.rejects(s.ad.pushMessagesStreamRaw({},{}),{code:'FOLD_SYNC_READ_ONLY'});
  await a.rejects(s.ad.deleteMessage({...topic,msgId:local[0].id,deletedAt:Date.now()}),{code:'FOLD_SYNC_READ_ONLY'});
  const memory=await s.c.searchMemories({...owner,query:'peridot',excludeCurrentTopic:false});a(memory.windows.some(w=>w.topicId===topic.topicId));
  a.deepEqual(await s.h.inspectRows(scope),local);a.equal(s.p.requests.length,1);
});
scenario('transient missing config and reconcile cannot tombstone an owned topic',async s=>{
  await s.send('zircon');const before=await s.frame();
  const cfg=join(s.p.root,s.p.agentPath);await fs.rename(cfg,cfg+'.temp');
  try {await s.c.reconcile().catch(e=>{a(e.status>=400)});await a.rejects(s.raw('zircon'));}
  finally {await fs.rename(cfg+'.temp',cfg)}
  a.deepEqual(await s.frame(),before);a.equal((await s.raw('zircon')).length,1);
});
scenario('config edit cannot silently remove a Fold topic from derived index',async s=>{
  await s.send('mica');const before=await s.frame();
  await s.p.write(s.p.agentPath,{...s.p.agent,topics:[]});
  try {await s.c.reconcile().catch(e=>{a(e.status>=400)});await a.rejects(s.manifest());}
  finally {await s.p.write(s.p.agentPath,s.p.agent)}
  a.deepEqual(await s.frame(),before);a.equal((await s.raw('mica')).length,1);
});
scenario('refuse native legacy writes and refuse diff on an unnegotiated client',async s=>{
  await s.send('basalt');const rows=await s.frame();
  await a.rejects(s.c.request('POST','/v1/chat/submit',{topic,trigger:'none',message:{id:'msg_side',role:'user',content:'other'}}));
  await a.rejects(s.c.request('POST','/v1/ingest/history-path',{path:s.file,origin:'electron'}));
  const adapter=createCentralSyncAdapter({chatDataService:{historySource:s.svc.historySource,client:{request(){a.fail('unnegotiated request')}}}});
  for(const name of ['handleSyncManifest','handleTopicDiff','handleMessageDiff']) await a.rejects(adapter[name]({}),{code:'FOLD_SYNC_READ_ONLY'});
  const states=await s.ad.loadTopicRecoveryStates({...owner,topicIds:[topic.topicId]});a.equal(states.get(topic.topicId).deleted,false);
  a.deepEqual(await s.frame(),rows);a.equal(s.p.requests.length,1);
});
test('P0-2B legacy-only temporary profile keeps original search and protocol',{timeout:20000},async t=>{
  const p=await deployment(t);
  const folder=join(p.root,'UserData',old.ownerId,'topics',old.topicId);await fs.mkdir(folder,{recursive:true});
  const file=join(folder,'history.json');const raw=JSON.stringify([{id:'msg_old',role:'user',timestamp:5,content:'garnet'}]);await fs.writeFile(file,raw);
  const svc=new ChatDataServiceFacade({binaryPath,appDataPath:p.root,notifyEnabled:false,logger:{info(){},warn:console.warn,error:console.error}});
  try {
    const c=await svc.start();a.equal(c.foldCommittedV1,false);const ad=createCentralSyncAdapter({chatDataService:svc});
    await ad.checkSyncVersion();await ad.reconcile();a.equal((await c.searchMessages({...old,query:'garnet'})).hits[0].message.msgId,'msg_old');
    const m=await ad.handleSyncManifest({manifestType:'topic',items:[],targetedOwners:[owner]});a.equal(m.results[0].topicId,old.topicId);a.equal(await fs.readFile(file,'utf8'),raw);
  } finally {await svc.stop()}
});
scenario('commit during a native read refreshes once; sustained drift fails closed',async s=>{
  await s.send('startword');const before=state(await s.frame());
  const inspect=s.h.inspectRows;let queries=0;
  s.h.inspectRows=async scope=>{
    const rows=await inspect(scope);
    if(++queries===1) await s.send('finalword');
    return rows;
  };
  const change=await s.diff(before);a.equal(change.pullMessageIds.length,2);a.equal(queries,2);
  a.equal(s.p.requests.length,2);s.h.inspectRows=inspect;
  const original=s.h.generation;let observed=0;
  s.h.generation=()=>{observed++;return Symbol()};
  try{await a.rejects(s.raw('finalword'),/FOLD_INDEX_CHANGED/);a.equal(observed,4)}finally{s.h.generation=original}
  a.equal((await s.raw('finalword')).length,1);a.equal(s.p.requests.length,2);
});
test('P0-2B catalog replace retries only rename, bounded and preimage guarded',async t=>{
  const {publishCatalog}=await import('../../native/router.mjs');
  const p=await deployment(t),file=join(p.root,'synthetic.json');await fs.writeFile(file,'a');
  const busy=()=>Object.assign(Error('busy'),{code:'EPERM'});
  let calls=0;
  await publishCatalog(file,'a','b',async(tmp,dst)=>{if(++calls===1)throw busy();await fs.rename(tmp,dst)},'win32');
  a.equal(calls,2);a.equal(await fs.readFile(file,'utf8'),'b');calls=0;
  await a.rejects(publishCatalog(file,'b','c',async()=>{calls++;throw busy()},'win32'),{code:'EPERM'});a.equal(calls,5);
  for(const change of ['stage','target']){
    calls=0;await a.rejects(publishCatalog(file,'b','c',async tmp=>{calls++;await fs.writeFile(change==='stage'?tmp:file,'different');throw busy()},'win32'),/CATALOG_CONFLICT/);
    a.equal(calls,1);a.equal(await fs.readFile(file,'utf8'),change==='stage'?'b':'different');
  }
});
