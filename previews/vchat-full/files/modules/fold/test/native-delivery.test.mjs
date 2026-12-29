import test from 'node:test';
import a from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openConfiguredFold} from '../native/deployment.mjs';
import {deployment as setup,deploymentTopic as topic,originalTopic as old} from './fixtures/topic-loop.mjs';
const p02=(name,run)=>test('P0-2 '+name,{timeout:15000},run);
const scope={itemType:'agent',itemId:topic.ownerId,topicId:topic.topicId};
const letter=(id='msg_bg',role='assistant',content='from desk')=>({id,role,name:'Mint',timestamp:123,content,...(role==='assistant'?{agentId:'Mint'}:{})});
async function backend(t,p,h){
  const {createChatCoreHost}=await import('../../services/chatCoreHost.js');
  const {createTopicSubmission}=await import('../../services/topicSubmission.js');
  const handlers=new Map(),legacy=[];
  const core=createChatCoreHost({ipcMain:{handle:(k,v)=>handlers.set(k,v),on(){}},getWindow:()=>({webContents:p.wc}),foldHost:h,
    getService:()=>({client:{async *chatHostFrames(){},async chat(n,b){legacy.push(b);return {id:'rust'};}}})});
  t.after(()=>core.stop());
  const sub=createTopicSubmission({getChatCore:()=>core});
  return {legacy,core,ipc:handlers.get('chat-core:command'),rows:()=>h.inspectRows(scope),
    submit:(message=letter(),triggerPolicy='none',args={})=>sub.submit({scope,message,triggerPolicy,...args})};
}
const waitIdle=(t,h)=>t.waitFor(()=>a.equal(h.active,false),{interval:10,timeout:4000});
p02('assistant append and user append, original metadata, no model, no shadow, no replay after restart',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h);
  const m={...letter(),avatarUrl:null,isThinking:false,finishReason:'completed',isGroupMessage:false,_metadata:{createdBy:'plugin',speaker_agent_id:'Mint',speaker_name:'Mint',isPluginReply:true}};
  const r=await b.submit(m);a(r.success);a.equal((await b.submit(m)).entryId,r.entryId);
  await b.submit(letter('m1','user','read only'));
  a.equal(p.requests.length,0);a.equal(b.legacy.length,0);const rows=await b.rows();a.equal(rows.length,2);a.equal(rows[0].agentId,'Mint');a.deepEqual(rows[0]._metadata,m._metadata);
  a.deepEqual(rows.map(r=>r.role),['assistant','user']);a.deepEqual(await h.readRows(scope),rows);
  const next=await p.open();a.deepEqual(await next.inspectRows(scope),rows);a.equal(next.size,0);
  const cold=await backend(t,p,next);a.equal((await cold.submit(m)).entryId,r.entryId);a.equal(p.requests.length,0);
  a((await p.send('human')).success);a.deepEqual(p.requests[0].body.messages.slice(1).map(m=>m.content),['human']);
  await a.rejects(fs.stat(join(p.root,'UserData','Cedar','topics','new','history.json')),{code:'ENOENT'});
});
p02('assistant invitation on one request only, dispatch replay survives restart, conflicts refuse before POST',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h);
  const dispatch={key:'a'.repeat(64),fingerprint:'b'.repeat(64)},args={dispatch,invitePrompt:'invite-only'};
  const input=letter();const [x,y]=await Promise.all([b.submit(input,'reply',args),b.submit({...input,timestamp:200},'reply',args)]);
  a(!x.replayed&&y.replayed);a.equal(x.entryId,y.entryId);await waitIdle(t,h);
  a.equal(p.requests.length,1);const payload=JSON.parse(p.requests[0].body.messages.at(-1).content);a.equal(payload.content,input.content);a.equal(payload.invitation,args.invitePrompt);a.equal(payload.role,'assistant');
  a.deepEqual((await b.rows()).map(x=>x.content),['from desk','ok']);
  const h2=await p.open(),b2=await backend(t,p,h2);a((await b2.submit(input,'reply',args)).replayed);
  for(const [m,opts] of [[letter('msg_other'),args],[input,{...args,invitePrompt:'wrong'}],[{...input,content:'altered'},args],[input,{...args,dispatch:{...dispatch,fingerprint:'q'}}]])await a.rejects(b2.submit(m,'reply',opts),{code:'CONFLICT'});
  await a.rejects(b2.submit(input),{code:'CONFLICT'});a.equal(p.requests.length,1);
  await p.send('human');a.deepEqual(p.requests[1].body.messages.slice(1).map(m=>m.content),['human']);
});
p02('busy main submission then queued append and reply settle FIFO without returning assistant drafts',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h),release=p.block();
  try{
    const ack=await b.ipc(p.event,'submit',{topic,message:{...letter('msg_1','user','main'),attachments:[]},trigger:'reply'});a(ack.success);
    await t.waitFor(()=>a.equal(p.requests.length,1));
    const x=await b.submit();await b.submit(letter('msg_3','user','last'),'reply');
    a.equal((await b.rows()).length,1);a.equal((await b.ipc(p.event,'withdraw',{topic,id:x.entryId})).success,false);
  }finally{release()}
  await t.waitFor(async()=>a.equal((await b.rows()).length,5),{timeout:5000,interval:15});
  a.deepEqual((await b.rows()).map(m=>m.content),['main','ok','from desk','last','ok']);a.equal(p.requests.length,2);a.deepEqual(p.requests[1].body.messages.slice(1).map(m=>m.content),['main','ok','last']);
});
p02('trusted background only, no renderer escalation, no old fallback',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h);
  for(const event of [p.event,{sender:p.wc,senderFrame:{}}])for(const trigger of ['none','reply'])a.equal((await b.ipc(event,'submit',{topic,message:letter(),trigger})).success,false);
  for (const patch of [{isThinking:true},{attachments:[{path:'file'}]},{topicId:'other'},{agentId:'x/../q'},{_metadata:{system:'bad'}}])await a.rejects(b.submit({...letter(),...patch}),{code:'UNSUPPORTED'});
  await a.rejects(b.submit(letter(),'reply',{scope:{...scope,topicId:'NEW'}}));
  a.equal(b.legacy.length,0);a.equal(p.requests.length,0);
  a.equal((await b.submit(letter(),'none',{scope:{...scope,topicId:'existing'}})).entryId,'rust');a.equal(b.legacy.length,1);
});
p02('same ID cannot promote append into UI request, revoke prevents either kind',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h),m=letter('msg_s','user');await b.submit(m);
  a.equal((await b.ipc(p.event,'submit',{topic,message:{...m,attachments:[]},trigger:'reply'})).code,'CONFLICT');
  await h.revokeContinuity(topic);for(const trigger of ['none','reply'])await a.rejects(b.submit(letter(),trigger),{code:'FORBIDDEN'});
  a.equal((await b.rows()).length,1);a.equal(p.requests.length,0);
});

async function readers(h,p) {
  const {ChatDataServiceFacade,ChatDataServiceClient}=await import('../../services/chatDataService/index.js');
  const facade=new ChatDataServiceFacade({appDataPath:p.root,foldHost:h});
  const c=facade.lifecycle.client=new ChatDataServiceClient({port:12345,authToken:'mock',historySource:facade.lifecycle.historySource});
  const calls=[];
  c.request=async(method,path)=>{calls.push(path);return {hits:[{message:{...topic,msgId:'ghost'}},{message:{...old,msgId:'legacy'}}],windows:[{...topic,messages:[]},{...old,messages:[]}],formattedResult:'stale'};};
  const {createCentralSyncAdapter}=await import('../../../VCPDistributedServer/Plugin/VCPMobileSync/sync/central.js');
  const adapter=createCentralSyncAdapter({chatDataService:facade,appDataPath:p.root});
  const frames=async(t=topic,ids=[])=>Array.fromAsync(adapter.readCommittedFrames([{...t,messageIds:ids}],new AbortController().signal));
  return {facade,c,adapter,frames,calls};
}
p02('cold CDS suppresses stale hit; exact query, exclusion, memory window, no admission or raw legacy ingest',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h);await b.submit();await p.send('needle');
  const next=await p.open(),{facade,c,calls}=await readers(next,p);
  const req={...topic,query:'NEEDLE'};const {hits}=await facade.searchMessages(req);a.equal(hits.length,1);a.equal(hits[0].message.contentText,'needle');a.equal(calls.length,0);
  const mixed=await c.searchMessages({...req,topicId:null});a.deepEqual(mixed.hits.map(x=>x.message.topicId),['new','existing']);
  const mem=await c.searchMemories({...req,topicId:null});a.equal(mem.formattedResult,'');a.equal(mem.windows.length,2);a.deepEqual(mem.windows[0].messages.map(m=>m.contentRaw),['from desk','needle','ok']);
  const filtered=await c.searchMemories({...req,currentTopicId:'new',excludeCurrentTopic:true});a.deepEqual(filtered.windows.map(w=>w.topicId),['existing']);
  a.throws(()=>c.ingestHistoryPath(join(p.root,'UserData','Cedar','topics','NEW','history.json')),/FOLD_OWNED/);
  a.equal(next.size,0);a.equal(p.requests.length,1);
});
p02('mobile canonical read maps source + generated answer without creating legacy files, missing ID and conflicting owner rejected',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h);await b.submit();await p.send('needle');const {frames,calls,adapter}=await readers(h,p);
  const live=await b.rows();const [frame]=await frames();a.deepEqual(frame.messages.map(m=>m.id),live.map(m=>m.id));a(frame.messages.every(m=>/^[0-9a-f]{64}$/.test(m.contentHash)));
  a.deepEqual((await frames(topic,['msg_bg']))[0].messages.map(m=>m.content),['from desk']);
  await a.rejects(frames(topic,['missing']));await a.rejects(frames({...topic,ownerType:'group'}));
  for(const method of ['handleMessageDiff','handleTopicDiff','handleSyncManifest','pushMessagesStreamRaw','deleteEntityTombstone','deleteMessage'])await a.rejects(adapter[method]({}),{code:'FOLD_SYNC_READ_ONLY'});
  a.equal(calls.length,0);await a.rejects(fs.stat(join(p.root,'UserData','Cedar','topics','new','history.json')),{code:'ENOENT'});
});
p02('queued private text not in CDS or canonical pull; no stale fallback on corrupt scope',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h),release=p.block(),{c,frames}=await readers(h,p);
  try{await b.submit(letter('msg_run'),'reply');await b.submit(letter('msg_hidden','user','not-yet'));a.deepEqual((await c.searchMessages({...topic,query:'not-yet'})).hits,[]);a(!JSON.stringify(await frames()).includes('not-yet'));}finally{release();}
  await t.waitFor(async()=>a.equal((await b.rows()).length,3));
  const folder=join(p.root,'fold-routes'),dir=(await fs.readdir(folder)).find(x=>x.startsWith('scope-'));
  const source=join(folder,dir,'pilot.json');const bytes=await fs.readFile(source);
  try {await fs.writeFile(source,'{}');await a.rejects(frames());await a.rejects(c.searchMessages({...topic,query:'not-yet'}));}finally{await fs.writeFile(source,bytes);}
});
p02('snapshot fails on concurrent revision and mixed owner alias',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h);await b.submit();const {facade}=await readers(h,p);
  const inspect=h.inspectRows;h.inspectRows=async s=>{const old=await inspect(s);await b.submit(letter('msg_after'));return old;};
  try{await a.rejects(facade.historySource.snapshot(topic),/FOLD_INDEX_CHANGED/);await a.rejects(facade.historySource.snapshot({...topic,ownerId:'cedar'}),/UNKNOWN_HISTORY_OWNER/);}finally{h.inspectRows=inspect;}
});
p02('offline backup refuses busy, duplicates and transfer; ZIP restores sole active scope and replay ledger',async t=>{
  const {spawnSync}=await import('node:child_process');const {fileURLToPath}=await import('node:url');
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h);await b.submit();await p.send('hi');const rows=await b.rows();
  const dir=await fs.mkdtemp(join(tmpdir(),'fold-backup-'));t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:5}));
  const backup=()=>spawnSync('python',['-I','-B',fileURLToPath(new URL('../../../backup.py',import.meta.url))],{cwd:dir,input:'n\nn\n\n',encoding:'utf8',env:{...process.env,PYTHONUTF8:'1'}});
  const path=join(dir,'AppData');await fs.cp(p.root,path,{recursive:true});a.equal(backup().status,1);
  await fs.rm(path,{recursive:true,maxRetries:5});await p.close();await fs.cp(p.root,path,{recursive:true});
  const oldpath=join(path,'UserData','Cedar','topics','new');await fs.mkdir(oldpath,{recursive:true});await fs.writeFile(join(oldpath,'history.json'),'[]');a.equal(backup().status,1);await fs.unlink(join(oldpath,'history.json'));
  const catalog=join(path,'fold-routes','routes.json'),raw=await fs.readFile(catalog);await fs.writeFile(catalog,JSON.stringify({...JSON.parse(raw),transferIntent:{}}));a.equal(backup().status,1);await fs.writeFile(catalog,raw);
  a.deepEqual(await fs.readdir(dir),['AppData']);const result=backup();a.equal(result.status,0,result.stdout+result.stderr);
  const zip=(await fs.readdir(dir)).find(x=>x.endsWith('.zip'));a(zip);const unzip=spawnSync('python',['-I','-B','-m','zipfile','-e',zip,'restored'],{cwd:dir});a.equal(unzip.status,0);
  const restored=join(dir,'restored','AppData');const reopened=await openConfiguredFold({root:restored,app:{getAppPath:()=>restored},getWindow:()=>null,localGrant:p.env().VCPCHAT_FOLD_LOCAL_GRANT},{VCPCHAT_APP_DATA_DIR:restored});
  try {a.deepEqual(await reopened.inspectRows(scope),rows);a.equal(reopened.size,0);a((await reopened.deliver({topic,message:letter(),trigger:'none'})).replayed);a.equal(p.requests.length,1);}finally{await reopened.drain();}
});

p02('assistant sender never shadows generated finish ID',async t=>{
  const p=await setup(t),h=await p.create(),received=[];
  h.setInitializer(async host=>host.attachFinish(({savedAnswer})=>({accept(e){if(e.type==='settled')received.push(savedAnswer(e.runId));},async close(){}})));
  const b=await backend(t,p,h);await b.submit(letter(),'reply');await waitIdle(t,h);
  const rows=await b.rows();a.equal(rows.length,2);a.deepEqual(received,[rows[1]]);a.equal(received[0].content,'ok');a.notEqual(rows[0].id,rows[1].id);
});
p02('stopping background run avoids composer, retains paused append through restart, resumes without POST',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h),release=p.block();
  try {
    await b.submit(letter(),'reply');await t.waitFor(()=>a.equal(p.requests.length,1));
    const receipt=await b.submit(letter('msg_hold','assistant','hold'));
    const stop=await b.ipc(p.event,'stop',{topic,reply:h.activity()[0].id,retractWithinMs:30000});a(stop.success);a.equal(stop.retracted,false);
    const waiting=await b.ipc(p.event,'waiting',{topic});a.equal(waiting.waiting.length,1);a.equal(waiting.waiting[0].state,'queued');a.equal(waiting.waiting[0].message.role,'assistant');
    const next=await p.open(),cold=await backend(t,p,next);a.equal((await cold.submit(letter('msg_hold','assistant','hold'))).entryId,receipt.entryId);
    a.equal((await cold.rows()).length,1);a((await cold.ipc(p.event,'resume',{topic})).success);
    await t.waitFor(async()=>a.equal((await cold.rows()).length,2));a.equal(p.requests.length,1);a.deepEqual((await cold.rows()).map(x=>x.content),['from desk','hold']);
  }finally{release()}
});
p02('library rejects archive alias to a live Fold topic but keeps Rust archived reads',async t=>{
  const {HistoryMutationQueue}=await import('../../services/historyMutationQueue.js');
  const {createTopicLibraryQuery}=await import('../../services/topicLibraryQuery.js');
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h);await b.submit();
  const q=new HistoryMutationQueue({foldHost:h,userDataDir:join(p.root,'UserData')});t.after(()=>q.dispose());
  const lib=createTopicLibraryQuery({agentDir:join(p.root,'Agents'),groupDir:join(p.root,'AgentGroups'),historyQueue:q,inspect:async()=>({status:'missing'})});
  await p.write(p.agentPath,{...p.agent,topics:[],archivedTopics:[{id:'new',name:'x'},{id:'existing',name:'y'}]});
  for (const id of ['new','existing']){const dir=join(q.userDataDir,'Cedar','archived-topics',id);await fs.mkdir(dir,{recursive:true});await fs.writeFile(join(dir,'history.json'),JSON.stringify([letter('msg_archive','user','old-text')]));}
  const preview=topicId=>lib.preview({...scope,location:'archive',topicId});a.equal((await preview('new')).status,'read-error');a.equal((await preview('existing')).status,'preview');
  await a.rejects(lib.select({...scope,location:'archive',search:'old-text',historySearch:true}),{code:'TOPIC_LOCATION_CONFLICT'});
  a.equal(p.requests.length,0);
});
p02('central client merges native and Fold pull frames and refuses stale snapshots',async t=>{
  const p=await setup(t),h=await p.create(),b=await backend(t,p,h);await b.submit();await p.send('human');
  const {adapter,c,frames}=await readers(h,p);const first=(await frames())[0];a.equal(first.messages.at(-1).timestamp,0);
  const seen=[];c.requestNdjson=async function*(method,url,body){seen.push(body);yield {kind:'topic',ok:true,...old,messages:[]}};
  const {EventEmitter}=await import('node:events');const res=new EventEmitter(),parts=[];Object.assign(res,{setHeader(){},flushHeaders(){},write(v){parts.push(String(v));return true;},end(){this.emit('finish')}});
  const selectors=[{...topic,messageIds:[]},{...old,messageIds:[]}];await adapter.pullMessagesStreamRaw(selectors,res);
  a.deepEqual(seen,[{topics:[selectors[1]]}]);const output=parts.join('').trim().split('\n').map(JSON.parse);a.equal(output.length,2);a.deepEqual(output[0].messages,first.messages);a.equal(output[1].topicId,'existing');
  await a.rejects(adapter.pullMessagesStreamRaw([selectors[0],selectors[0]],res));a.equal(seen.length,1);
});
