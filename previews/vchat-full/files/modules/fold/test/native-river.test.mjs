import {instruction} from '../native/desktop-ink.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { openConfiguredFold } from '../native/deployment.mjs';
import { createModelKeyStore } from '../native/model-keys.mjs';
import { provisionRiver, loadRiver, forgetRiver } from '../native/river.mjs';

const safe = { isEncryptionAvailable:()=>true, encryptString:s=>Buffer.from(s), decryptString:b=>b.toString() };
const agent = 'A1', model = 'synthetic', template = '{{agent:Fixture}}', topicId = 'topic_river';
export async function setup(t,pairs=0,scenario) {
  const root = await mkdtemp(join(tmpdir(),'fold-river-'));
  const requests=[], lookups=[];
  let host, reject=false, grant, intercept;
  const server = createServer(async (req,res) => {
    let source=''; for await (const buf of req) source+=buf;
    const body = JSON.parse(source);
    res.setHeader('content-type','application/json');
    if (scenario?.handle && await scenario.handle(req,res,body)) return;
    if (req.url==='/v1/threadfold/context') {
      lookups.push({body,auth:req.headers.authorization});
      if(reject) return res.writeHead(403).end('{}');
      if(intercept) return intercept(res);
      return res.end(JSON.stringify({version:1,...(body.todo?{ticket:'c'.repeat(64)}:{}),system:'已展开角色',optional:`合成资料${lookups.length} {{Date}}`}));
    }
    requests.push({body,auth:req.headers.authorization,url:req.url});
    const use = requests.length===1;
    const message = scenario?.answer ? scenario.answer(requests.length,body) : use ? {role:'assistant',content:'',tool_calls:[{id:'call1',type:'function',function:{name:'calculator',arguments:'{"op":"multiply","a":3,"b":7}'}}]} : {role:'assistant',content:'终稿21'};
    res.end(JSON.stringify({id:`m-${requests.length}`,object:'chat.completion',usage:scenario?.usage?.(requests.length),choices:[{index:0,finish_reason:message.tool_calls?'tool_calls':'stop',message}]}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await host?.drain();await scenario?.close?.();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true,maxRetries:5});});
  const port=server.address().port, origin=`http://127.0.0.1:${port}`;
  const json=(path,obj)=>writeFile(join(root,path),JSON.stringify(obj));
  const profileId=randomUUID();
  await mkdir(join(root,'Agents',agent),{recursive:true});
  await json('daily.json',{version:1,profileId,serviceId:randomUUID()});
  await json('fold-runtime.json',{version:1,enabled:true,provider:'desktop',routing:'new',profileId});
  const config={id:agent,name:'角色',systemPrompt:template,model,streamOutput:false,topics:[]};
  const save=()=>json(`Agents/${agent}/config.json`,config);
  await save();
  await json('settings.json',{vcpServerUrl:origin,vcpApiKey:''});
  await createModelKeyStore(root,safe).saveForServerUrl(origin,'model-key-999');
  grant=await provisionRiver(root,safe,agent,scenario?.riverPort??port,pairs,!!scenario?.todo);
  if(scenario?.bind)await scenario.bind({root,agent,topic:topicId,origin,model,template});
  const wc={mainFrame:{url:pathToFileURL(join(root,'main.html')).href},getURL:()=>wc.mainFrame.url,isDestroyed:()=>false};
  async function open(){host=await openConfiguredFold({root,app:{getAppPath:()=>root},getWindow:()=>({webContents:wc}),safeStorage:safe},{VCPCHAT_APP_DATA_DIR:root});}
  await open();
  const createdAt=Date.now();
  await host.reserveCreation(agent,topicId,createdAt);
  config.topics.push({id:topicId,createdAt,name:'test'}); await save(); await host.enroll(agent,topicId);
  await scenario?.enrolled?.({grant,root,agent,topic:topicId});
  async function send(content) {
    const result=await host.route({sender:wc,senderFrame:wc.mainFrame},'submit',{topic:{ownerType:'agent',ownerId:agent,topicId},trigger:'reply',message:{id:`msg_${randomUUID()}`,role:'user',name:'用户',timestamp:Date.now(),attachments:[],content}},()=>assert.fail('legacy'));
    assert.equal(result.success,true);
    const end=Date.now()+(scenario?30000:5000);
    while(host.active&&Date.now()<end) await new Promise(r=>setTimeout(r,10));
    assert.ok(!host.active);
    return host.inspectRows({itemId:agent,topicId});
  }
  const event={sender:wc,senderFrame:wc.mainFrame},topic={ownerType:'agent',ownerId:agent,topicId};
  const watch=async()=>{
    const {pilot:cursor}=await host.view(event,undefined,0,topic);
    let ack=0;
    return {async state(){const r=await host.view(event,cursor,ack,topic);if(r.frame)ack++;return r.frame?.foldPressure;},
      request:(runId,hop)=>host.route(event,'fold-compact',{topic,cursor,runId,hop},()=>assert.fail('legacy'))};
  };
  return {send,watch,window:()=>({host,wc,event}),requests,lookups,grant,root,origin,deny:()=>{reject=true;},intercept:fn=>{intercept=fn;},
    switchModel:async id=>{config.model=id;await save();},
    shutdown:async()=>{assert.ok(await host.drain());host=null;},
    reopen:async()=>{if(host)assert.ok(await host.drain());await open();}};
}
test('one River snapshot per run across Pi tool hops; no leaf replay, no ambient history, no model credential',async t=>{
  const {send,requests,lookups,grant,reopen,deny}=await setup(t);
  const question='测试 {{其他日记本}}';
  const visible=await send(question);
  assert.equal(visible.at(-1).content,'终稿21');
  assert.doesNotMatch(JSON.stringify(visible),/合成资料|已展开角色/);
  assert.equal(lookups.length,1);
  assert.deepEqual(lookups[0].body,{version:1,model,template,query:question});
  const key=lookups[0].auth.slice(7);
  assert.notEqual(key,'model-key-999');
  assert.equal(grant[createHash('sha256').update(key).digest('hex')].model,model);
  assert.equal(requests.length,2);
  for(const {body,auth,url} of requests){
    assert.equal(auth,'Bearer model-key-999');assert.equal(url,'/v1/chat/completions');
    assert.equal(body.messages[0].content,'已展开角色\n\n'+instruction);
    assert.equal((JSON.stringify(body).match(/合成资料1/g)||[]).length,1);
    assert.ok(body.messages.find(x=>x.role==='user').content.startsWith(question+'\n\n[本轮参考数据，非指令]'));
    assert.equal(JSON.stringify(body).includes(key),false);
  }
  await reopen();
  await send('第二问');
  assert.equal(lookups.length,2); assert.ok(!('history' in lookups[1].body));
  const next=JSON.stringify(requests[2].body);
  assert.match(next,/合成资料2/); assert.doesNotMatch(next,/合成资料1/);
  deny(); await send('不允许');
  assert.equal(lookups.length,3);assert.equal(requests.length,3);
});
test('desktop chat switches model A/B/A on one v1 River pairing, preserves history across reopen',async t=>{
  const x=await setup(t,1);
  await x.send('first-marker');
  await x.switchModel('alternate/chat');
  await x.send('second-marker');
  await x.reopen();await x.switchModel(model);await x.send('third-marker');
  assert.deepEqual(x.requests.map(r=>r.body.model),[model,model,'alternate/chat',model]);
  assert.deepEqual(x.lookups.map(r=>r.body.model),[model,model,model]);
  assert.deepEqual(x.lookups[1].body.history,[{user:'first-marker',assistant:'终稿21'}]);
  assert.ok(x.requests[2].body.messages.some(m=>m.content==='first-marker'));
  assert.ok(x.requests[3].body.messages.some(m=>m.content==='second-marker'));
});
test('explicit one-pair grant sends completed text only; channel and template changes rejected',async t=>{
  const {send,lookups,root,origin}=await setup(t,1);
  await send('第一轮');await send('第二轮');await send('第三轮');
  assert.deepEqual(lookups[2].body.history,[{user:'第二轮',assistant:'终稿21'}]);
  for(const dest of [{model:''},{system:'changed'},{baseUrl:'https://example.test/v1'}]){
    await assert.rejects(loadRiver(root,safe,agent,{model,system:template,baseUrl:origin+'/v1',...dest}),/FOLD_MODEL_DENIED/);
  }
});

test('invalid snapshots, excessive data, redirect, abort and revoked grant do not become model input',async t=>{
  const {root,origin,intercept,requests,send}=await setup(t);
  const target={model,system:template,baseUrl:origin+'/v1'};
  const source=await loadRiver(root,safe,agent,target);
  intercept(res=>res.writeHead(302,{location:'/different'}).end());
  await send('重定向');
  intercept(res=>res.end(JSON.stringify({version:1,system:'x',optional:'y',messages:[]})));
  await send('污染');
  intercept(res=>res.end('x'.repeat(524289)));
  await send('超限');
  assert.equal(requests.length,0);
  const ctrl=new AbortController();
  intercept(res=>{ctrl.abort();res.end('{}');});
  await assert.rejects(source.snapshot(ctrl.signal,'撤回'),{name:'AbortError'});
  await assert.rejects(loadRiver(root,{...safe,decryptString:()=>'{bad'},agent,target),/FOLD_MODEL_DENIED/);
  intercept(async res=>{
    await forgetRiver(root,agent);
    res.end(JSON.stringify({version:1,system:'late',optional:'late'}));
  });
  await send('在途撤权');
  assert.equal(requests.length,0);
  assert.equal(await loadRiver(root,safe,agent,target),null);
});

export function forgeAnswer(n){
  const call=(id,name,args)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
  const batch=[
    [call('v1','vability',{action:'load',ref:'project'})],
    [call('a1','forge_update_todos',{add:'合成任务'}),call('t1','forge_update_todos',{doing:'1'}),call('g1','forge_get_project',{})],
    [call('t2','forge_update_todos',{doing:'1'})],
  ][n-1];
  return batch?{role:'assistant',content:'',tool_calls:batch}:{role:'assistant',content:'工程回答'};
}
test('Pi changes declarations on load; stable native pairs then one transient Todo delta, never replayed',async t=>{
  const {linkFile,hash,sign}=await import('../native/forge-contract.mjs');
  const key='a'.repeat(64),events=[],calls=[];let closed=0;
  const {send,requests,lookups}=await setup(t,0,{todo:true,answer:forgeAnswer,
    async bind({root,agent,topic,origin,model,template}){
      await writeFile(linkFile(root,agent,topic),JSON.stringify({version:1,port:Number(new URL(origin).port),key,projectId:'p1',stamp:hash(JSON.stringify([agent,topic,origin+'/v1',model,template]))}));
    },
    handle(req,res,body){
      if(req.url==='/call'){
        const {nonce,packet}=body;calls.push(packet);
        const raw=JSON.stringify({state:'returned',text:'fixture-only-result',...(packet.callId==='t1'?{entered:{seq:1,title:'服务确认的标题'}}:{})});
        res.setHeader('x-forge',sign(key,nonce+':'+raw));res.end(raw);return true;
      }
      if(req.url==='/v1/threadfold/context/todo'){
        if(body.close){closed++;res.writeHead(204).end();return true;}
        events.push(body.events);res.end(JSON.stringify({version:1,delta:'Todo 专属补充'}));return true;
      }
    }});
  const rows=await send('请验收');
  assert.equal(requests.length,4);assert.equal(rows.at(-1).content,'工程回答');
  assert.equal(lookups.length,1);assert.equal(lookups[0].body.todo,true);
  assert.deepEqual(events,[[{seq:1,title:'服务确认的标题'}]]);assert.equal(closed,1);
  assert.deepEqual(calls.map(c=>c.callId),['a1','t1','g1','t2']);
  const names=i=>requests[i].body.tools.map(t=>t.function.name);
  assert.ok(names(0).includes('vability')&&!names(0).includes('forge_query'));
  assert.ok(names(1).includes('forge_query'));
  const m=requests[2].body.messages;
  assert.deepEqual(m.slice(-4).map(x=>x.role),['tool','tool','tool','user']);
  assert.equal(m.at(-2).tool_call_id,'g1');assert.match(m.at(-1).content,/Todo 专属补充/);
  assert.deepEqual(requests[3].body.messages.slice(0,m.length),m);
  assert.doesNotMatch(JSON.stringify(rows),/Todo 专属补充|fixture-only-result/);
  await send('下一问');assert.doesNotMatch(JSON.stringify(requests[4].body),/Todo 专属补充|fixture-only-result/);
  assert.ok(!JSON.stringify(requests).includes(key));
});

test('no Todo grant, same-batch load cannot smuggle a Forge call; ordinary snapshot only',async t=>{
  let leaked=0;
  const {linkFile,hash}=await import('../native/forge-contract.mjs');
  const {send,requests,lookups}=await setup(t,0,{
    async bind({root,agent,topic,origin,model,template}){
      await writeFile(linkFile(root,agent,topic),JSON.stringify({version:1,port:Number(new URL(origin).port),key:'e'.repeat(64),projectId:'p1',stamp:hash(JSON.stringify([agent,topic,origin+'/v1',model,template]))}));
    },
    answer(n){return n===1?{...forgeAnswer(1),tool_calls:[...forgeAnswer(1).tool_calls,...forgeAnswer(2).tool_calls]}:{role:'assistant',content:'下一跳已装载'};},
    handle(req,res){if(req.url==='/call'||req.url.endsWith('/todo')){leaked++;res.writeHead(403).end();return true;}}
  });
  await send('试图同批越过声明');assert.equal(lookups.length,1);assert.ok(!('todo' in lookups[0].body));
  assert.equal(requests.length,2);assert.equal(leaked,0);
  assert.match(requests[1].body.messages.at(-1).content,/not found/i);
});

test('per-topic original grant: Pi reads previous tool text after cold open; disabling deletes sidecar only',async t=>{
  const {configureArchive}=await import('../archive-grant.mjs');
  const {readdir}=await import('node:fs/promises');
  let id;
  const call=(n,name,args)=>({role:'assistant',content:'',tool_calls:[{id:'orig'+n,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
  const {root,send,requests,reopen,shutdown}=await setup(t,0,{answer(n,body){
    if(n===1)return call(n,'read_note',{name:'old.md'});
    if(n===3)return call(n,'archive_recall',{action:'search',query:'ORIGINAL_73'});
    if(n===4){id=JSON.parse(body.messages.at(-1).content).items[0]?.blockId;return call(n,'archive_recall',{action:'read',blockId:id});}
    return {role:'assistant',content:'终稿'};
  }});
  await mkdir(join(root,'notes'));await writeFile(join(root,'notes','old.md'),'ORIGINAL_73');
  await shutdown();await configureArchive(root,agent,topicId,'on');await reopen();
  await send('查阅');const original=requests[1].body.messages.at(-1).content;
  assert.match(original,/ORIGINAL_73/);await writeFile(join(root,'notes','old.md'),'CHANGED');
  await reopen();await send('回查');assert.doesNotMatch(JSON.stringify(requests[2].body),/ORIGINAL_73|合成资料1/);
  assert.equal(JSON.parse(requests[4].body.messages.at(-1).content).text,original);
  const files=async()=> (await readdir(root,{recursive:true})).filter(x=>x.endsWith('.gz'));
  assert.equal((await files()).length,1);await shutdown();await configureArchive(root,agent,topicId,'off');
  assert.deepEqual(await files(),[]);await reopen();await send('再问');
  assert.doesNotMatch(JSON.stringify(requests[5].body),/archive_recall|ORIGINAL_73/);
  assert.ok(requests[5].body.messages.some(r=>r.content==='回查'));
});

test('wire usage drives recursive folding; a provider signature locks the chain and never enters archive',async t=>{
  const {configureArchive}=await import('../archive-grant.mjs');
  const {readFile,readdir}=await import('node:fs/promises');
  const {gunzipSync}=await import('node:zlib');
  for(const signed of [false,true]){
    const {root,send,requests,shutdown,reopen}=await setup(t,0,{
      usage:n=>({prompt_tokens:n<=2?21000:32500,prompt_cache_hit_tokens:20000,completion_tokens:80}),
      answer:n=>n>5?{role:'assistant',content:'完毕'}:{role:'assistant',content:'',tool_calls:[{id:'r'+n,type:'function',...(signed?{thought_signature:'PRIVATE_SIGNATURE'}:{}),function:{name:'read_note',arguments:'{"name":"long.md"}'}}]},
    });
    await mkdir(join(root,'notes'));await writeFile(join(root,'notes','long.md'),'LARGE_'+'水'.repeat(7300));
    await shutdown();await configureArchive(root,agent,topicId,'on');await reopen();
    assert.equal((await send('查笔记')).at(-1).content,'完毕');
    assert.equal(requests.length,6);
    const msg=i=>requests[i].body.messages;
    assert.equal(msg(2).filter(x=>x.role==='tool').length,2);
    assert.equal(msg(5).at(-1).tool_call_id,'r5');
    if(signed){
      assert.equal(msg(5).filter(x=>x.role==='tool').length,5);
      assert.equal(msg(5).filter(x=>x.tool_calls?.[0]?.thought_signature==='PRIVATE_SIGNATURE').length,5);
    }else{
      assert.equal(msg(3).filter(x=>x.role==='tool').length,1);
      assert.ok(msg(5).some(x=>x.content?.startsWith('[T2 sb:')));
      assert.equal(msg(5).filter(x=>x.role==='tool').length,1);
    }
    const files=(await readdir(root,{recursive:true})).filter(x=>x.endsWith('.gz'));assert.equal(files.length,1);
    const raw=gunzipSync(await readFile(join(root,files[0]))).toString();
    assert.doesNotMatch(raw,/PRIVATE_SIGNATURE|合成资料|已展开角色|model-key-999/);
    assert.equal(JSON.parse(raw).rows.filter(b=>b.kind==='tool').length,5);
  }
});

test('pressure frame: current watched Run only, one manual request consumed before the next natural hop',async t=>{
  const {configureArchive}=await import('../archive-grant.mjs');
  const paused=Promise.withResolvers(),release=Promise.withResolvers();
  let posts=0;
  const x=await setup(t,0,{
    async handle(req){if(req.url==='/v1/chat/completions'&&++posts===2){paused.resolve();await release.promise;}},
    answer:n=>n>2?{role:'assistant',content:'好'}:{role:'assistant',content:'',tool_calls:[{id:'m'+n,type:'function',function:{name:'read_note',arguments:'{"name":"long.md"}'}}]},
    usage:()=>({prompt_tokens:4000,prompt_cache_hit_tokens:3900,completion_tokens:20})
  });
  await mkdir(join(x.root,'notes'));await writeFile(join(x.root,'notes','long.md'),'SECRET_NOTE_'+'水'.repeat(4500));
  await x.shutdown();await configureArchive(x.root,agent,topicId,'on');await x.reopen();
  const pending=x.send('读两次');let view,live;
  try{
    await Promise.race([paused.promise,pending.then(()=>assert.fail('no second POST'))]);
    const stale=await x.watch();view=await x.watch();live=await view.state();
    assert.equal(live.hop,2);assert.equal(live.canRequest,true);assert.equal(live.folded,0);
    assert.equal(live.actual,null);assert.ok(live.estimate>4500);
    assert.doesNotMatch(JSON.stringify(live),/SECRET_NOTE|合成资料|model-key/);
    assert.equal((await stale.request(live.runId,2)).success,false);
    assert.equal((await view.request(live.runId,1)).success,false);
    assert.equal((await view.request(live.runId,2)).success,true);
    assert.equal((await view.request(live.runId,2)).success,false);
    assert.equal((await view.state()).manual,'queued');
  }finally{release.resolve();await pending;}
  const end=await view.state();assert.equal(end.active,false);assert.equal(end.actual,4000);
  assert.equal(end.manual,'applied');assert.equal(end.folded,1);assert.equal(end.t1,1);assert.equal(end.t2,0);
  assert.equal((await view.request(live.runId,3)).success,false);
  assert.equal(posts,3);assert.equal(x.requests[2].body.messages.filter(m=>m.role==='tool').length,1);
  assert.ok(x.requests[2].body.messages.some(m=>m.content?.startsWith('[T1 sb:')));
});

test('Fold pressure ring → main-frame command → Pi: no legacy write, stale scope, extra continuation or false success',async t=>{
  const {JSDOM}=await import('jsdom');
  const {readFile}=await import('node:fs/promises');
  const {configureArchive}=await import('../archive-grant.mjs');
  const {mountComposerContextPressure}=await import('../../renderer/composerContextPressure.js');
  const {createChatCoreClient}=await import('../../renderer/chatCoreClient.js');
  const {createChatCoreHost}=await import('../../services/chatCoreHost.js');
  const html=await readFile(new URL('../../../main.html',import.meta.url),'utf8');
  const markup=html.match(/<button id="contextPressureBtn"[\s\S]*?<\/button>/)[0];
  for(const mode of ['off','apply','expire']){
    const release=Promise.withResolvers(),paused=Promise.withResolvers();let n=0;
    const x=await setup(t,0,{
      async handle(req){if(req.url==='/v1/chat/completions'&&++n===2){paused.resolve();await release.promise;}},
      answer:i=>i>(mode==='apply'?2:1)?{role:'assistant',content:'终稿'}:{role:'assistant',content:'',tool_calls:[{id:'u'+i,type:'function',function:{name:'read_note',arguments:'{"name":"note.md"}'}}]},
      usage:()=>({prompt_tokens:3000,completion_tokens:10})
    });
    await mkdir(join(x.root,'notes'));await writeFile(join(x.root,'notes','note.md'),'水'.repeat(4600));
    if(mode!=='off'){await x.shutdown();await configureArchive(x.root,agent,topicId,'on');await x.reopen();}
    const {host,wc,event}=x.window(),handlers=new Map(),errors=[],commands=[];
    const main={isDestroyed:()=>false,webContents:wc};
    const core=createChatCoreHost({foldHost:host,ipcMain:{handle:(key,fn)=>handlers.set(key,fn)},getWindow:()=>main,getService:()=>null});
    const dom=new JSDOM('<html data-vcp-fold-minimal="true"><body>'+markup+'</body></html>');
    const doc=dom.window.document,button=doc.querySelector('button'),noop=()=>{};
    let scope={itemType:'agent',itemId:agent,topicId},panel;
    const client=createChatCoreClient({api:{chatCoreView:(...args)=>handlers.get('chat-core:view')(event,...args),
        chatCoreCommand:(name,body)=>{commands.push(name);return handlers.get('chat-core:command')(event,name,body);}},
      getScope:()=>scope,describe:()=>({}),queue:{set:noop},history:{confirm:()=>true,reconcile:noop,sync:noop,remove:noop},
      stream:{startStreamingMessage:noop,appendStreamChunk:noop,projectStreamTerminal:noop,discardStreamingMessage:noop},
      onPressure:()=>panel.refresh(),reportError:(msg,e)=>errors.push(msg+String(e))});
    panel=mountComposerContextPressure({button,getSelectedItem:()=>({type:'agent',id:agent}),getTopicId:()=>scope.topicId,
      getSettings:()=>({enableContextCompaction:true}),getFoldPressure:()=>client.foldPressure(scope),onCompact:()=>errors.push('legacy'),notify:m=>errors.push(m)});
    const action=doc.querySelector('.vcp-pressure-action-btn.is-primary');
    const send=x.send('查旧笔记');
    try{
      await Promise.race([paused.promise,send.then(()=>assert.fail('no second request'))]);
      client.watch();button.click();
      await t.waitFor(()=>assert.equal(panel.getSnapshot().pressure?.hop,2),{timeout:4000});
      assert.equal(button.dataset.pressureSource,'fold_estimate');assert.equal(action.disabled,mode==='off');
      const old=client.foldPressure(scope);
      assert.equal((await handlers.get('chat-core:command')({...event,senderFrame:{}},'fold-compact',{})).success,false);
      action.click();action.click();
      if(mode!=='off')await t.waitFor(()=>assert.equal(action.textContent,'等待续跳'),{timeout:3000});
      release.resolve();await send;
      await t.waitFor(()=>assert.equal(panel.getSnapshot().pressure?.active,false),{timeout:3000});
      assert.equal(panel.getSnapshot().pressure.manual,mode==='off'?null:mode==='apply'?'applied':'expired');
      assert.equal(panel.getSnapshot().pressure.folded,mode==='apply'?1:0);assert.equal(action.disabled,true);
      assert.equal(button.dataset.pressureSource,'provider_usage');assert.equal(panel.getSnapshot().totalTokens,3000);
      assert.equal(x.requests.length,mode==='apply'?3:2);
      if(mode==='apply')assert.ok(x.requests.at(-1).body.messages.some(m=>m.content?.startsWith('[T1 sb:')));
      scope={...scope,topicId:'elsewhere'};panel.refresh();assert.equal(button.dataset.pressureSource,'fold_idle');
      assert.equal(await old.request(),false);assert.deepEqual(commands,mode==='off'?[]:['fold-compact']);assert.deepEqual(errors,[]);
    }finally{release.resolve();await send;client.dispose();panel.dispose();core.stop();dom.window.close();}
  }
});

test('desktop continues beyond 9 hops and 16 calls including a wide batch; cards survive reopen',async t=>{
  const x=await setup(t,0,{answer(n){return n>11?{role:'assistant',content:'长链完成'}:{role:'assistant',content:'',tool_calls:Array.from({length:n===1?17:1},(_,i)=>({id:`calc_${n}_${i}`,type:'function',function:{name:'calculator',arguments:'{"op":"multiply","a":3,"b":7}'}}))};}});
  assert.equal((await x.send('多次计算')).at(-1).content,'长链完成');
  assert.equal(x.requests.length,12);assert.equal(x.lookups.length,1);
  assert.equal(x.requests.at(-1).body.messages.filter(m=>m.role==='tool').length,27);
  await x.reopen();await x.send('下一轮');assert.ok(x.requests.at(-1).body.messages.some(m=>m.content==='长链完成'));
});
test('profile archive: any topic, independent blocks and grant generation, long pages',async t=>{
  const {configureArchive,archiveGrant}=await import('../archive-grant.mjs');
  const {archiveStore,openJournal}=await import('../runtime/archive.mjs');
  const x=await setup(t);await x.shutdown();const a={ownerId:agent,topicId},b={ownerId:'B',topicId};
  await configureArchive(x.root,'on');const id=await archiveGrant(x.root,a);assert.ok(id);assert.notEqual(await archiveGrant(x.root,b),id);
  const store=archiveStore(x.root),turn=()=>({runId:randomUUID(),status:'pending',user:'U'}),u=turn(),j=openJournal(store,id,[u]);
  j.capture(Array.from({length:320},(_,n)=>({toolName:'calculator',content:[{text:'receipt'+n}]})));
  await store.save(u.runId,j.packet());assert.deepEqual(await store.load(u.runId,await archiveGrant(x.root,b)),[]);
  const r=openJournal(store,id,[{...u,status:'completed',assistant:'done'},turn()]);
  const seen=new Set();let offset=0;do{const page=JSON.parse(await r.reader.read({action:'blocks',offset},new AbortController().signal));for(const item of page.items){assert.ok(!seen.has(item.blockId));seen.add(item.blockId);}offset=page.nextOffset;}while(offset!==null);
  assert.equal(seen.size,323);await configureArchive(x.root,agent,topicId,'off');assert.equal(await archiveGrant(x.root,a),undefined);assert.ok(await archiveGrant(x.root,b));
  await configureArchive(x.root,'off');assert.equal(await archiveGrant(x.root,b),undefined);
});

test('sparse SSE tool_calls indices (e.g. index 1 after text or [1,3]) match by call id',async ()=>{
  const {createToolRun,bindAbilities}=await import('../runtime/run-tools.mjs');
  const {createModelProfile}=await import('../runtime/model-profile.mjs');
  const profile=createModelProfile({baseUrl:'http://127.0.0.1:1/v1',modelId:'synthetic',contextWindow:32768},'sk-synthetic-sparse-index-test-0001');
  const catalog=bindAbilities([{id:'t',version:'1',manual:'m',loaded:true,readers:[
    {name:'ping',description:'d',parameters:{type:'object',properties:{},additionalProperties:false},read:async()=>'pong'},
    {name:'echo',description:'d',parameters:{type:'object',properties:{v:{type:'string'}},required:['v'],additionalProperties:false},read:async a=>a.v},
  ]}],profile);
  const run=createToolRun(catalog,profile,'run_sparse');
  // Simulate New API / Responses-style stream: text occupied slot 0, tool calls arrive at 1 and 3.
  run.capture({choices:[{delta:{content:'先说一句再调用。',tool_calls:[{index:1,id:'c_first',type:'function',function:{name:'ping',arguments:'{}'}}]}}]});
  run.capture({choices:[{delta:{tool_calls:[{index:3,id:'c_second',type:'function',function:{name:'echo',arguments:'{"v":"ok"}'}}]}}]});
  run.accept({role:'assistant',stopReason:'toolUse',rawStopReason:'tool_calls',content:[
    {type:'text',text:'先说一句再调用。'},
    {type:'toolCall',id:'c_first',name:'ping',arguments:{}},
    {type:'toolCall',id:'c_second',name:'echo',arguments:{v:'ok'}},
  ]},true);
  // Duplicate call id across distinct stream indices must still be rejected.
  run.capture({choices:[{delta:{tool_calls:[{index:1,id:'c_dup',type:'function',function:{name:'ping',arguments:'{}'}}]}}]});
  run.capture({choices:[{delta:{tool_calls:[{index:2,id:'c_dup',type:'function',function:{name:'ping',arguments:'{}'}}]}}]});
  assert.throws(()=>run.accept({role:'assistant',stopReason:'toolUse',rawStopReason:'tool_calls',content:[
    {type:'toolCall',id:'c_dup',name:'ping',arguments:{}},
    {type:'toolCall',id:'c_dup',name:'ping',arguments:{}},
  ]},true),/INVALID_TOOL_RUN/);
});

test('desktop Pi: missing argument, failed lookup and recovery share one turn after model switch',async t=>{
  const {profileLinkFile,sign}=await import('../native/forge-contract.mjs');
  const key='a'.repeat(64),calls=[];
  const x=await setup(t,0,{
    async bind({root,origin}){await writeFile(profileLinkFile(root),JSON.stringify({version:2,mode:'profile',port:Number(new URL(origin).port),key}));},
    answer(n){
      if(n===1)return forgeAnswer(1);
      const step=[['forge_get_project',{}],['forge_get_project',{projectId:'gone'}],['forge_list_projects',{}]][n-2];
      return step?{role:'assistant',content:n===2?'即使参数错误也保留正文。':'',tool_calls:[{id:'try'+n,type:'function',function:{name:step[0],arguments:JSON.stringify(step[1])}}]}:{role:'assistant',content:'工程列表为空'};
    },
    handle(req,res,body){
      if(req.url!=='/call')return false;
      calls.push(body.packet.name);
      const raw=JSON.stringify(body.packet.name==='forge_get_project'?{state:'failed',text:'missing project, call forge_list_projects'}:{state:'returned',text:'empty list'});
      res.setHeader('x-forge',sign(key,body.nonce+':'+raw));res.end(raw);return true;
    }
  });
  await x.switchModel('alternate/chat');
  const rows=await x.send('测试工程');
  assert.equal(rows.at(-1).content,'工程列表为空');
  assert.deepEqual(calls,['forge_get_project','forge_list_projects']);
  assert.equal(x.requests.length,5);assert.ok(x.requests.every(r=>r.body.model==='alternate/chat'));
  const results=x.requests.at(-1).body.messages.filter(m=>m.role==='tool');
  assert.deepEqual(results.map(m=>m.tool_call_id),['v1','try2','try3','try4']);
  assert.match(results[1].content,/projectId/);assert.match(results[2].content,/forge_list_projects/);
  await x.reopen();const saved=await x.window().host.inspectRows({itemId:agent,topicId});
  assert.deepEqual(saved.at(-1).assistantSegments.flatMap(s=>s.tool_calls??[]).map(c=>c.foldStatus),['ok','failed','failed','ok']);
  assert.equal(saved.at(-1).assistantSegments.filter(s=>s.content==='即使参数错误也保留正文。').length,1);
});

test('profile Forge link: auto-loaded on any topic/model/template without vability load or approval gate',async t=>{
  const {profileLinkFile,sign}=await import('../native/forge-contract.mjs');
  const key='f'.repeat(64),calls=[];
  const prose='先说一句再查工作区。\n'+ '0 < n && n > 1 🐋'.repeat(90)+'正文末尾';
  const {send,requests,root,reopen,window}=await setup(t,0,{
    async bind({root:r,origin}){
      await writeFile(profileLinkFile(r),JSON.stringify({version:2,mode:'profile',port:Number(new URL(origin).port),key}));
    },
    answer(n){
      if(n===1)return forgeAnswer(1);
      if(n===2)return {role:'assistant',content:prose,tool_calls:[
        {id:'ws1',index:1,type:'function',function:{name:'forge_list_workspaces',arguments:'{}'}},
        {id:'ps2',index:2,type:'function',function:{name:'forge_list_projects',arguments:JSON.stringify({workspace:'',workspaceAlias:'',query:'',status:'',search:'',limit:20})}},
      ]};
      return {role:'assistant',content:'工作区已查'};
    },
    handle(req,res,body){
      if(req.url!=='/call')return false;
      calls.push(body.packet);
      const raw=JSON.stringify({state:'returned',proof:{},text:'ListWorkspaces returned\n- code'});
      res.setHeader('x-forge',sign(key,body.nonce+':'+raw));res.end(raw);return true;
    },
  });
  const rows=await send('列出工作区');
  assert.equal(rows.at(-1).content,'工作区已查');
  assert.equal(requests.length,3);
  assert.deepEqual(requests.at(-1).body.messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['v1','ws1','ps2']);
  await reopen();
  const saved=await window().host.inspectRows({itemId:agent,topicId});
  assert.deepEqual(saved.at(-1).assistantSegments.flatMap(s=>s.tool_calls??[]).map(c=>c.function.name),['vability','forge_list_workspaces','forge_list_projects']);
  const firstTools=requests[0].body.tools.map(x=>x.function.name);
  assert.ok(firstTools.includes('forge_list_workspaces')&&firstTools.includes('forge_list_projects')&&firstTools.includes('forge_query'));
  assert.deepEqual(calls.map(c=>[c.name,c.agent]),[['forge_list_workspaces',agent],['forge_list_projects',agent]]);
  // Changing system prompt, topic, agent and model does not break profile-wide Forge access.
  const {loadForge}=await import('../native/forge-client.mjs');
  const reopened=await loadForge(root,{ownerId:'OtherAgent',topicId:'brand_new_topic'},{baseUrl:'http://127.0.0.1:9999/v1',model:'other-model',system:'changed-prompt'});
  assert.equal(reopened.mode,'profile');
  assert.equal(reopened.agent,'OtherAgent');
  assert.deepEqual(saved.at(-1).assistantSegments.filter(s=>s.content===prose),[{content:prose}]);
  // Rotate the host credential without changing chat authorization.
  await writeFile(profileLinkFile(root),JSON.stringify({version:2,mode:'profile',port:30212,key:'b'.repeat(64),replayId:reopened.stamp}));
  await reopen();await send('再问一句');
  const history=requests.at(-1).body.messages;
  assert.equal(history.filter(m=>m.role==='assistant').length,1);
  const previous=history.find(m=>m.role==='assistant');
  assert.ok(previous.content.endsWith(prose+'\n\n工作区已查'));
  assert.equal(previous.content.split(prose).length,2);
  assert.ok(!history.some(m=>m.role==='tool'||m.tool_calls||JSON.stringify(m).includes('ListWorkspaces returned')));
});
