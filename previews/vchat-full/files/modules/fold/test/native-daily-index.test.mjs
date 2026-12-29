import test from 'node:test';
import a from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';

import {validateHandshake,ChatDataServiceLifecycle,REQUIRED_CAPABILITIES} from '../../services/chatDataService/lifecycle.js';
import {createChatCoreHost} from '../../services/chatCoreHost.js';
import {isCoreDown,describeCoreNotice} from '../../renderer/chatCoreStatus.js';
import desktop from '../native/helium-desktop.cjs';
const hello={type:'ready',protocolVersion:3,schemaVersion:3,port:8123,authToken:'test',instanceId:'local',viewToken:'',foldCommittedV1:true,capabilities:['fold.index-only']};
const mixed={...hello,viewToken:'view',capabilities:REQUIRED_CAPABILITIES};
test('daily index: protocol number alone never selects the runtime role',()=>{
  validateHandshake(mixed);validateHandshake(hello,true);
  a.throws(()=>validateHandshake(hello),{code:'CORE_INCOMPATIBLE'});
  for(const change of [mixed,{viewToken:'view'},{topicArchiveV1:true},{foldCommittedV1:false},{capabilities:['fold.index-only','view']},{capabilities:null}])
    a.throws(()=>validateHandshake({...hello,...change},true),{code:'FOLD_INDEX_INCOMPATIBLE'});
  for(const port of [0,-1,65536])a.throws(()=>validateHandshake({...hello,port},true));
});
test('daily index: unavailable port never opens loopback; only active, exact TLS can remain independent',()=>{
  const host=new URL(desktop.fixed.origin).hostname,opts={host,servername:host,port:443,rejectUnauthorized:true};
  const can=desktop.canConnect;
  a(can(opts,true,undefined,true,true));a(!can(opts,true,undefined,true));a(!can(opts,true,undefined,false,true));
  for(const change of [{servername:'other.invalid'},{host:'other.invalid'},{port:80},{rejectUnauthorized:false},{socket:{}}])a(!can({...opts,...change},true,undefined,true,true));
  const loop={host:'127.0.0.1',port:8123};a(!can(loop,false,undefined,true,true));a(!can(loop,false,8124,true,true));a(can(loop,false,8123,false,true));
});
test('daily index: legacy CLI refusal blocks retries until manual recovery, without permitting legacy mode',async t=>{
  let count=0,args;
  const service=new ChatDataServiceLifecycle({appDataPath:'fixture',binaryPath:process.execPath,indexOnly:true,historySource:{committedBatches(){}},logger:{error(){},warn(){}},spawn(_,argv,opts){
    count++;args=argv; a.equal(opts.env.VCP_CDS_FOLD_PIPE,'1');
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){}});
    queueMicrotask(()=>child.emit('exit',2,null));return child;
  }});
  t.after(()=>service.stop());await a.rejects(service.start(),{code:'FOLD_INDEX_INCOMPATIBLE'});
  a(args.includes('--fold-index-only'));a.equal(service.state.status,'blocked');a.equal(service.restartTimer,null);
  await a.rejects(service.start());a.equal(count,1);await a.rejects(service.retry());a.equal(count,2);
});
test('daily index: role follows catalog, not a caller-selected downgrade',()=>{
  const daily=new ChatDataServiceLifecycle({foldHost:{dailyOnly:true},indexOnly:false});
  a.equal(daily.indexOnly,true);a.match(daily.binaryPath,/vcp_fold_index(?:\.exe)?$/);
  const mixed=new ChatDataServiceLifecycle({foldHost:{dailyOnly:false}});
  a.equal(mixed.indexOnly,false);a.match(mixed.binaryPath,/vcp_chat_data_service(?:\.exe)?$/);
});
test('daily index: no private pipe means no child',async t=>{
  let count=0;const service=new ChatDataServiceLifecycle({appDataPath:'fixture',binaryPath:process.execPath,indexOnly:true,spawn(){count++;throw Error('spawned')},logger:{error(){}}});
  t.after(()=>service.stop());await a.rejects(service.start());a.equal(count,0);a.equal(service.state.status,'blocked');
});
test('daily index: renderer receives index degradation, not a chat pause; legacy commands and host stream remain unavailable',async t=>{
  const calls=[],handlers=new Map(),signals=[];let retried=0;
  const wc={isDestroyed:()=>false,mainFrame:{},send:(name,s)=>signals.push([name,s])};
  const event={sender:wc,senderFrame:wc.mainFrame};
  const service={state:{status:'blocked',code:'BINARY_NOT_FOUND'},retry:async()=>{retried++;service.state={status:'ready'}},client:{chat(name){calls.push(name);return {}},async *chatHostFrames(){calls.push('watch');yield {}}},lifecycle:{handshake:hello}};
  const foldHost={dailyOnly:true,classify:()=> 'original',route:(e,n,b,forward)=>forward(n,b)};
  const h=createChatCoreHost({foldHost,ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},getWindow:()=>({webContents:wc}),getService:()=>service});
  t.after(()=>h.stop());const invoke=(name,...args)=>handlers.get('chat-core:'+name)(event,...args);
  a(isCoreDown(service.state));const status=await invoke('state');a(!isCoreDown(status));a.match(describeCoreNotice(status).text,/索引/);a.equal(describeCoreNotice(status).action,'重试');
  h.serviceState({status:'starting'});a.match(describeCoreNotice(signals.at(-1)[1]).text,/索引/);
  a.equal(describeCoreNotice({status:'starting'}),null);
  h.serviceState({status:'restarting'});a(!isCoreDown(signals.at(-1)[1]));a.match(describeCoreNotice(signals.at(-1)[1]).text,/索引/);
  a.equal((await invoke('command','submit',{topic:{}})).success,false);a.equal((await invoke('view',{})).success,false);
  a.equal((await h.command('runtime',{})).success,false);a.equal(describeCoreNotice(await invoke('retry')),null);a.equal(retried,1);a.deepEqual(calls,[]);
});
