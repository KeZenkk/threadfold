import test from 'node:test';
import a from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {openRouter} from '../native/router.mjs';
import {loopback,frame,done} from './fixtures/topic-loop.mjs';
import archive from '../../services/topicArchiveHost.js';
import core from '../../services/chatCoreHost.js';
const spec=(name,f)=>test('S12-E '+name,{timeout:16000},f);
const hash=s=>createHash('sha256').update(s).digest('hex');
const topic={ownerType:'agent',ownerId:'Larch',topicId:'oak'};
const scope={itemType:'agent',itemId:'Larch',topicId:'oak'};
const other={...topic,topicId:'pine'},group={...topic,ownerType:'group',ownerId:'Trees'};
const first=[{role:'user',content:'private-before',id:'msg_prior',timestamp:12},{role:'assistant',id:'original-id',content:'older-answer',timestamp:14}];
const raw=JSON.stringify(first,null,2)+'\n';
const action=(action='import',s=raw)=>({topic,createdAt:11,action,sha:hash(s)});
const question=(id='msg_new')=>({topic,trigger:'reply',message:{id,name:'A',role:'user',content:'next',attachments:[],timestamp:25}});
const windowOf=()=>{const mainFrame={url:'file:///synthetic/main.html'},webContents={mainFrame,isDestroyed:()=>false,getURL:()=>mainFrame.url,send(){}};return {webContents,isDestroyed:()=>false,event:{sender:webContents,senderFrame:mainFrame}};};
async function setup(t){
 const base=await fs.mkdtemp(join(tmpdir(),'pjomr-s12e-')),root=join(base,'fold-routes');
 const legacy=join(base,'UserData','Larch','topics','oak','history.json'),cfg=join(base,'Agents','Larch','config.json');
 const save=async(p,s)=>{await fs.mkdir(dirname(p),{recursive:true});await fs.writeFile(p,s)};
 await save(legacy,raw);await save(cfg,JSON.stringify({topics:[{id:'oak',createdAt:11},{id:'pine',createdAt:12}]}));
 const {requests,profile}=await loopback(t,(res,n)=>res.end(frame('new-'+n,'stop')+done));
 const win=windowOf(),event=win.event;
 const options={root,port:Number(new URL(profile('fixture').config.baseUrl).port),url:win.webContents.getURL(),getWindow:()=>win,initial:async()=>[topic,other],groups:[group],continuity:{serviceId:randomUUID(),enabled:true,epoch:1}};
 let h;const close=async()=>{if(h)a(await h.drain());h=null;};
 const open=async(handoff,extra)=>{await close();h=await openRouter({...options,handoff,...extra});return h};
 t.after(async()=>{await close();await fs.rm(base,{recursive:true,force:true,maxRetries:5})});
 const folder=async()=>join(root,(await fs.readdir(root)).find(p=>p.startsWith('scope-')));
 const route=(body)=>h.route(event,'submit',body,()=>a.fail('unexpected fallback'));
 const send=async()=>{a((await route(question())).success);await t.waitFor(()=>a(!h.active),{interval:8,timeout:4200});return h.readRows(scope);};
 return {open,close,get h(){return h},folder,route,send,base,root,win,event,options,requests,save,legacy,cfg,read:()=>fs.readFile(legacy,'utf8')};
}
spec('cold prefix retains native IDs and timestamps, never grants replay; rollback carries the appended pair',async t=>{
 const x=await setup(t);const h=await x.open(action());a.equal(h.classify(topic),'pilot');a.equal(h.classify(other),'original');a.equal(h.classify(group),'original');
 await a.rejects(x.read(),{code:'ENOENT'});a.deepEqual(await h.inspectRows(scope),first);a.equal(h.size,0);
 const local=await h.readRows(scope);a.deepEqual(local,first);local[0].content='spoof';a.deepEqual(await h.readRows(scope),first);
 a.equal((await x.route(question('msg_prior'))).code,'CONFLICT');a.equal(x.requests.length,0);
 const all=await x.send();a.deepEqual(all.slice(0,2),first);a.deepEqual(all.map(m=>m.content),['private-before','older-answer','next','new-1']);a.equal(x.requests.length,1);a.deepEqual(x.requests[0].messages.filter(m=>m.role!=='system').map(m=>m.content),['next']);
 await a.rejects(h.replaceRows(all,all.slice(1),scope),/IMPORTED_READ_ONLY/);
 await x.open();a.deepEqual(await x.h.inspectRows(scope),all);a.equal(x.requests.length,1);
 await a.rejects(x.open(action('rollback')),/HANDOFF_CONFLICT/);await a.rejects(x.read(),{code:'ENOENT'});
 await x.open(action('rollback',JSON.stringify(all)));a.equal(x.h.classify(topic),'original');a.deepEqual(JSON.parse(await x.read()),all);a.equal(x.h.pilotTopics().length,0);
 let calls=0;await x.h.route(x.event,'submit',question(),()=>calls++);a.equal(calls,1);a.equal(x.requests.length,1);
 await x.open();a.equal(x.h.classify(topic),'original');a.deepEqual(JSON.parse(await x.read()),all);
});
for(const phase of ['prepared','detached','installed'])for(const direction of ['import','rollback'])spec(`${direction} resumes after ${phase} without dispatch`,async t=>{
 const x=await setup(t);if(direction==='rollback') await x.open(action());
 await a.rejects(x.open(action(direction),{checkpoint:p=>{if(p===phase)throw Error('CUT')}}),/CUT/);
 const cat=()=>fs.readFile(join(x.root,'routes.json'),'utf8').then(JSON.parse);
 a.equal((await cat()).transferIntent.action,direction);
 await a.rejects(x.open({...action(direction),sha:'0'.repeat(64)}),/HANDOFF_CONFLICT/);
 const h=await x.open();a.equal((await cat()).transferIntent,undefined);
 if(direction==='import'){a.deepEqual(await h.readRows(scope),first);await a.rejects(x.read(),{code:'ENOENT'});await x.open(action('rollback'));}
 a.equal(x.h.classify(topic),'original');a.equal(await x.read(),raw);a.equal(x.requests.length,0);
});
for(const field of ['queue','returned','round','intent','reply'])spec('Rust pending '+field+' blocks migration even in displaced record',async t=>{
 const x=await setup(t);await x.save(join(x.base,'databases/chat_core/other.json'),JSON.stringify({topic:{...topic,ownerId:'larch'},[field]:[{}]}));
 await a.rejects(x.open(action()),/HANDOFF_CONFLICT/);a.equal(await x.read(),raw);a.equal(x.requests.length,0);
});
for(const p of ['AgentGroups/Larch/config.json','UserData/Larch/topic-archive-intents/oak.json','UserData/Larch/topic-archive-tombstones/oak.json','UserData/Larch/archived-topics/oak/history.json'])spec('conflicting '+p+' blocks both writers',async t=>{
 const x=await setup(t);await x.save(join(x.base,p),'{}');await a.rejects(x.open(action()),/HANDOFF_CONFLICT/);a.equal(await x.read(),raw);
});
for(const [kind,change] of [['wrong timestamp',{createdAt:19}],['group',{topic:group}],['path',{topic:{...topic,topicId:'../oak'}}],['hash',{sha:'a'.repeat(64)}],['invalid operation',{action:'force'}]])spec('denies '+kind,async t=>{
 const x=await setup(t);await a.rejects(x.open({...action(),...change}),/HANDOFF/);a.equal(await x.read(),raw);
});
for(const [kind,m] of [['attachment',{attachments:[{}]}],['tool',{role:'tool'}],['incomplete',{isThinking:true}],['duplicate',{id:'msg_prior'}],['cross-topic',{topicId:'pine'}]])spec('unsupported transcript '+kind+' leaves original unchanged',async t=>{
 const x=await setup(t),text=JSON.stringify([first[0],{...first[1],...m}]);await x.save(x.legacy,text);await a.rejects(x.open(action('import',text)),/HANDOFF_CONFLICT/);a.equal(await x.read(),text);
});
spec('never accepts corrupted prefix or second live history',async t=>{
 const x=await setup(t);await x.open(action());await x.close();const p=join(await x.folder(),'legacy.snapshot');await x.save(p,raw+' ');await a.rejects(x.open(),/HANDOFF_CONFLICT/);await x.save(p,raw);await x.save(x.legacy,'[]');await a.rejects(x.open(),/HANDOFF_CONFLICT/);a.equal(await x.read(),'[]');
});
spec('catalog lease bars competing handoff',async t=>{
 const x=await setup(t);await x.open();await a.rejects(openRouter({...x.options,handoff:action()}));a.equal(await x.read(),raw);a.equal(x.h.classify(topic),'original');
});
spec('archive, restore and purge fenced before any native transaction',async t=>{
 const x=await setup(t);const h=await x.open(action());let calls=0;const fail=()=>{throw Error('unexpected operation')};const archiveHost=archive.createTopicArchiveHost({historyQueue:{userDataDir:join(x.base,'UserData'),foldHost:h,runOwner:fail},agentConfigManager:{runAgentOperation:fail,writeAgentConfig:fail},runGroupConfigOperation:fail,admission:{withIdleTopic:fail},withExclusiveSync:()=>{calls++;return 'original'}});
 for(const k of ['archive','restore','purge'])await a.rejects(async()=>archiveHost.move(scope,k),/Fold/);a.equal(calls,0);a.equal(await archiveHost.move({...scope,topicId:'pine'},'archive'),'original');a.equal(calls,1);
});
spec('main and registered auxiliary windows: only original scopes reach Rust, no Fold fallback for unknown, nested or group alias',async t=>{
 const x=await setup(t);const h=await x.open(action()),aux=windowOf(),handlers=new Map(),sent=[];
 const host=core.createChatCoreHost({foldHost:h,getWindow:()=>x.win,getAuxWindows:()=>[aux],ipcMain:{handle:(n,f)=>handlers.set(n,f)},getService:()=>({client:{async chat(n,b){sent.push(b.topic);return {ok:true}},async *chatHostFrames({signal}){yield {queues:[],turns:[]};if(!signal.aborted)await new Promise(r=>signal.addEventListener('abort',r,{once:true}))}},lifecycle:{handshake:{port:31234,viewToken:'mock'},start:async()=>true}})});
 try{
 const submit=(e,t)=>handlers.get('chat-core:command')(e,'submit',{topic:t});
 for(const e of [x.event,aux.event])for(const target of [group,other])a((await submit(e,target)).success);
 a.deepEqual(sent,[group,other,group,other]);
 for(const target of [topic,{...group,ownerId:'Larch'},{...other,topicId:'new'},{...other,topicId:'sidechat_12_a'}])a(!(await submit(aux.event,target)).success);
 a(!(await submit({...aux.event,senderFrame:{}},other)).success);a(!(await handlers.get('chat-core:view')(aux.event,topic)).success);a.equal(sent.length,4);a.equal(x.requests.length,0);
 }finally{host.stop()}
});

spec('real Rust text response metadata survives the second import and exact byte return',async t=>{
 const x=await setup(t),last={...first[1],isThinking:false,finishReason:'completed',contextUsage:{inputTokens:76,outputTokens:8,prefixEstimate:21}};
 const text=JSON.stringify([first[0],last],null,2);await x.save(x.legacy,text);await x.open(action('import',text));a.deepEqual(await x.h.inspectRows(scope),[first[0],last]);await x.open(action('rollback',text));a.equal(await x.read(),text);
});
spec('side branch parent cannot be silently detached',async t=>{
 const x=await setup(t);await x.save(x.cfg,JSON.stringify({topics:[{id:'oak',createdAt:11,forkFromTopicId:'pine'}]}));await a.rejects(x.open(action()),/HANDOFF_CONFLICT/);a.equal(await x.read(),raw);
});
spec('prepared handoff cannot complete under different service or epoch',async t=>{
 const x=await setup(t);await a.rejects(x.open(action(),{checkpoint:()=>{throw Error('CUT')}}),/CUT/);
 for(const change of [{epoch:2},{serviceId:randomUUID()}])await a.rejects(x.open(undefined,{continuity:{...x.options.continuity,...change}}),/HANDOFF/);
 a.equal(await x.read(),raw);await x.open();a.equal(x.h.classify(topic),'pilot');
});
spec('disallow renderer branch/snapshot writes in isolated dual routes',async t=>{
 const x=await setup(t);const h=await x.open(action());const {initialize}=await import('../../ipc/sideChatHandlers.js');const {default:fixture}=await import('../../../tests/helpers/trusted-main-sender.cjs');
 const main=fixture.createTrustedMainSender(),handlers=new Map();initialize({USER_DATA_DIR:join(x.base,'UserData'),mainWindow:main.mainWindow,historyMutationQueue:{foldHost:h},ipcMain:{handle:(k,v)=>handlers.set(k,v)}});
 for(const op of ['create-child','save-metadata','create-snapshot','update-branch','delete-child'])a.equal((await handlers.get('side-chat:'+op)(main.event,'Larch','oak')).error,'FOLD_BRANCH_UNAVAILABLE');a.equal(h.size,0);
});
spec('conflicting file at recovery never overwritten by rollback',async t=>{
 const x=await setup(t);await x.open(action());await a.rejects(x.open(action('rollback'),{checkpoint:s=>{if(s==='detached')throw Error('CUT')}}),/CUT/);
 await x.save(x.legacy,'[]');await a.rejects(x.open(),/HANDOFF_CONFLICT/);a.equal(await x.read(),'[]');await fs.unlink(x.legacy);await x.open();a.equal(await x.read(),raw);
});
spec('alias group spelling is not a second route',async t=>{
 const x=await setup(t);await a.rejects(x.open(undefined,{groups:[group,{...group,topicId:'OAK'}]}),/INVALID_GROUP/);
});
spec('withdrawn authority cannot roll back into a fresh Rust writer',async t=>{
 const x=await setup(t);await x.open(action());await x.h.revokeContinuity(topic);await a.rejects(x.open(action('rollback')),/HANDOFF_CONFLICT/);await a.rejects(x.read(),{code:'ENOENT'});
});
spec('tampered staged legacy pin blocks recovery before publishing ownership',async t=>{
 const x=await setup(t);await a.rejects(x.open(action(),{checkpoint:p=>{if(p==='prepared')throw Error('CUT')}}),/CUT/);
 await x.save(x.legacy,'[]');await a.rejects(x.open(),/HANDOFF_CONFLICT/);a.equal(await x.read(),'[]');await x.save(x.legacy,raw);await x.open();a.deepEqual(await x.h.inspectRows(scope),first);
});
spec('unsupported metadata cannot pretend to be finished numeric usage',async t=>{
 const x=await setup(t);for(const contextUsage of [{inputTokens:-1},{tokens:'arbitrary'},[1],null]){
 const bytes=JSON.stringify([{...first[1],isThinking:false,contextUsage}]);await x.save(x.legacy,bytes);await a.rejects(x.open(action('import',bytes)),/HANDOFF_CONFLICT/);a.equal(await x.read(),bytes);}
});
spec('missing pin together with missing snapshot is not an empty conversation',async t=>{
 const x=await setup(t);await x.open(action());await x.close();const path=join(x.root,'routes.json'),cat=JSON.parse(await fs.readFile(path,'utf8'));
 delete cat.rows.find(r=>r.imported).imported.sha;await x.save(path,JSON.stringify(cat));await fs.unlink(join(await x.folder(),'legacy.snapshot'));
 await a.rejects(x.open(),/HANDOFF_CONFLICT/);
});
spec('rollback cannot downgrade a later Fold grant even with the old import plan',async t=>{
 const x=await setup(t);await x.open(action());await x.open(undefined,{continuity:{...x.options.continuity,epoch:2}});await x.h.readRows(scope);await x.close();
 await a.rejects(x.open(action('rollback')),/HANDOFF_CONFLICT/);await a.rejects(x.read(),{code:'ENOENT'});
});
for(const state of ['pending','queue','returned'])spec('rollback blocks '+state+' without new execution',async t=>{
 const x=await setup(t);await x.open(action());await x.send();await x.close();const dir=await x.folder();
 const path=join(dir,(await fs.readdir(dir)).find(s=>s.startsWith('topic-')),'history.json');
 const d=JSON.parse(await fs.readFile(path,'utf8'));const [turn]=d.turns;d.replay.runs=[];
 if(state==='pending'){delete turn.assistant;turn.status='pending';}else{d.mailbox={queue:[],returned:[],paused:true};d.mailbox[state].push({requestId:turn.requestId,user:turn.user});d.turns=[];}
 await x.save(path,JSON.stringify(d));await a.rejects(x.open(action('rollback')),/HANDOFF_CONFLICT/);await a.rejects(x.read(),{code:'ENOENT'});a.equal(x.requests.length,1);
});
