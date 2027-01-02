import {transcript,reply} from './fixtures/responses.mjs';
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
    const raw = JSON.parse(source);
    const body = req.url==='/v1/responses'?transcript(req,raw):raw;
    res.setHeader('content-type','application/json');
    if(req.url==='/v1/responses')scenario?.wire?.(raw);
    if (scenario?.handle && await scenario.handle(req,res,body)) return;
    if (req.url==='/v1/threadfold/context') {
      lookups.push({body,auth:req.headers.authorization});
      if(reject) return res.writeHead(403).end('{}');
      if(intercept) return intercept(res);
      return res.end(JSON.stringify({version:1,...(body.todo?{ticket:'c'.repeat(64)}:{}),system:'已展开角色',optional:`合成资料${lookups.length} {{Date}}`}));
    }
    requests.push({body,raw,auth:req.headers.authorization,url:req.url});
    const use = requests.length===1;
    const message = scenario?.answer ? scenario.answer(requests.length,body) : use ? {role:'assistant',content:'',tool_calls:[{id:'call1',type:'function',function:fcFunction('calculator',{op:'multiply',a:3,b:7})}]} : {role:'assistant',content:'终稿21'};
    if(req.url==='/v1/chat/completions' && scenario?.chatReply)return res.end(JSON.stringify({id:'chatcmpl-'+requests.length,model,choices:[{index:0,message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));
    res.end(reply(requests.length,message,scenario?.usage?.(requests.length)));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await host?.drain();await scenario?.close?.();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true,maxRetries:5});});
  const port=server.address().port, origin=`http://127.0.0.1:${port}`;
  const json=(path,obj)=>writeFile(join(root,path),JSON.stringify(obj));
  const profileId=randomUUID();
  await mkdir(join(root,'Agents',agent),{recursive:true});
  await json('daily.json',{version:1,profileId,serviceId:randomUUID()});
  await json('fold-runtime.json',{version:1,enabled:true,provider:'desktop',routing:'new',profileId});
  const config={id:agent,name:'角色',systemPrompt:template,model,streamOutput:scenario?.stream===true,topics:[]};
  const save=()=>json(`Agents/${agent}/config.json`,config);
  await save();
  await json('settings.json',{vcpServerUrl:origin,vcpApiKey:''});
  await createModelKeyStore(root,safe).saveForServerUrl(origin,'model-key-999');
  grant=await provisionRiver(root,safe,agent,scenario?.riverPort??port,pairs,!!scenario?.todo);
  if(scenario?.bind)await scenario.bind({root,agent,topic:topicId,origin,model,template});
  const wc={mainFrame:{url:pathToFileURL(join(root,'main.html')).href},getURL:()=>wc.mainFrame.url,isDestroyed:()=>false};
  async function open(){host=await openConfiguredFold({root,app:{getAppPath:()=>root},getWindow:()=>({webContents:wc}),safeStorage:safe,tavernGuidance:scenario?.tavernGuidance,observeTavern:scenario?.observeTavern},{VCPCHAT_APP_DATA_DIR:root});}
  await open();
  const createdAt=Date.now();
  await host.reserveCreation(agent,topicId,createdAt);
  config.topics.push({id:topicId,createdAt,name:'test'}); await save(); await host.enroll(agent,topicId);
  await scenario?.enrolled?.({grant,root,agent,topic:topicId});
  async function send(content, attachments=[]) {
    const result=await host.route({sender:wc,senderFrame:wc.mainFrame},'submit',{topic:{ownerType:'agent',ownerId:agent,topicId},trigger:'reply',message:{id:`msg_${randomUUID()}`,role:'user',name:'用户',timestamp:Date.now(),attachments,content}},()=>assert.fail('legacy'));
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
    chatModels:async ids=>{config.foldChatModels=ids;await save();},
    native:async mapping=>{config.foldNativeProtocols=mapping;await save();},
    efforts:async rows=>{config.foldEffortPresets=rows;await save();},
    editCard:async text=>{config.systemPrompt=text;await save();},
    shutdown:async()=>{assert.ok(await host.drain());host=null;},
    reopen:async()=>{if(host)assert.ok(await host.drain());await open();}};
}
for (const choice of ['auto','open','closed']) test('desktop display text: bubble header, isolation and '+choice+' disclosure', {timeout:16000}, async t=>{
  const {JSDOM}=await import('jsdom');
  const {createChatCoreClient}=await import('../../renderer/chatCoreClient.js');
  const {createMessageSkeleton}=await import('../../renderer/domBuilder.js');
  const dom=new JSDOM('<div id="chatMessages"></div>',{pretendToBeVisual:true});
  const complete=Promise.withResolvers();
  const doc=dom.window.document, old=globalThis.document;
  globalThis.document=doc;
  t.after(()=>{if(old===undefined)delete globalThis.document;else globalThis.document=old;dom.window.close()});
  const first='TEST_NOTE_883 <img src=x>', second='\n尾部', release=Promise.withResolvers(), finish=Promise.withResolvers();
  const f=await setup(t,0,{stream:true,async handle(req,res){
    if(req.url==='/v1/threadfold/context')return false;
    if(req.url!=='/v1/chat/completions'){res.writeHead(400).end();return true}
    res.setHeader('content-type','text/event-stream');
    const send=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'chatcmpl-test',model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    send({role:'assistant',reasoning_content:first,thought_signature:'SYNTH_SIGNATURE_553'});
    await release.promise;send({reasoning_content:second});await finish.promise;
    send({content:'BODY_ONLY'});await complete.promise;
    send({},'stop');res.end('data: [DONE]\n\n');return true;
  }});
  await f.chatModels([model]);
  const {host,event}=f.window(),scope={itemType:'agent',itemId:agent,topicId};
  const frames=[],errors=[],events=[],root=doc.getElementById('chatMessages');
  const {createToolPresentation}=await import('../../renderer/toolPresentation.js');
  const presenter=createToolPresentation({root});t.after(()=>presenter.dispose());
  const client=createChatCoreClient({api:{async chatCoreView(target,key,ack){
    const result=await host.view(event,key,ack,target);if(result.frame)frames.push(result.frame);return result;
  }},getScope:()=>scope,describe:()=>({name:'Test'}),history:{sync(){},confirm:()=>true,reconcile(){},remove(){}},
  queue:{set(){}},returned:{flush(){},restore(){}},reportError:(...e)=>errors.push(e),stream:{
    startStreamingMessage(item){root.append(createMessageSkeleton(item,{},null,{document:doc}).messageItem)},
    appendStreamChunk(){},discardStreamingMessage(){},
    projectStreamTerminal(id,reason,ctx,payload){const body=root.querySelector('.md-content');body.textContent=payload.fullResponse;presenter.apply(body)}
  }});
  client.onTurn(e=>events.push(e));client.watch();
  const pending=f.send('demo');const panel=()=>root.querySelector('details.fold-thought');
  try {
    await t.waitFor(()=>assert(panel()||errors.length),{timeout:4500,interval:10});assert.deepEqual(errors,[]);
    const box=panel();assert(box.open);assert.equal(box.lastElementChild.textContent,first);assert(!box.querySelector('img'));
    const summary=box.querySelector('summary'), clock=box.querySelector('.fold-thought-time');
    assert.match(summary.textContent,/正在思考/);assert(box.classList.contains('is-thinking'));
    assert.equal(summary.querySelectorAll('svg').length,2);
    const initial=clock.textContent;
    if(choice!=='auto')summary.click();
    if(choice==='open')summary.click();
    await t.waitFor(()=>assert.notEqual(clock.textContent,initial),{timeout:2000,interval:15});
    release.resolve();
    await t.waitFor(()=>assert.equal(box.lastElementChild.textContent,first+second),{timeout:3500,interval:10});
    assert.equal(box.open,choice!=='closed');
    finish.resolve();
    await t.waitFor(()=>assert.match(summary.textContent,/思考摘要/),{timeout:3000,interval:10});
    assert.equal(box.open,choice==='open');assert(!box.classList.contains('is-thinking'));
    const finalTime=clock.textContent;
    assert.match(finalTime,/^\d+\.\d 秒$/);
    complete.resolve();const rows=await pending;
    assert.equal(clock.textContent,finalTime);
    await t.waitFor(()=>assert.equal(root.querySelector('.md-content').lastChild?.textContent,'BODY_ONLY'),{timeout:3500,interval:10});
    const body=root.querySelector('.md-content');assert.equal(body.childNodes.length,2);assert(body.firstChild===box);
    assert.equal(panel(),box);assert.equal(box.open,choice==='open');assert.equal(box.lastElementChild.textContent,first+second);
    assert.equal(root.querySelectorAll('details.fold-thought').length,1);
    assert(frames.some(frame=>frame.foldThoughts?.some(n=>n.append&&n.text===second)));
    assert(!JSON.stringify(frames).includes('SYNTH_SIGNATURE_553'));
    assert(!JSON.stringify([events,rows,frames.map(f=>f.changes)]).includes('TEST_NOTE_883'));
    assert.deepEqual(errors,[]);
  } finally {release.resolve();finish.resolve();complete.resolve();client.dispose();await pending}
  const note=(await displaySnapshot(f)).foldThoughts[0];
  assert.equal(note.text,first+second);assert.equal(note.thinking,false);assert(note.elapsedMs>=50);
  assert.equal(note.elapsedMs,frames.flatMap(f=>f.foldThoughts??[]).find(n=>!n.thinking).elapsedMs);
  await f.reopen();assert(!JSON.stringify(await displaySnapshot(f)).includes('TEST_NOTE_883'));
});

test('desktop thought timeline follows tools live, on regroup and on resubscribe', {timeout:20000}, async t=>{
  const {JSDOM}=await import('jsdom');
  const {createChatCoreClient}=await import('../../renderer/chatCoreClient.js');
  const {createMessageSkeleton}=await import('../../renderer/domBuilder.js');
  const {createHostedToolCallCard}=await import('../../renderer/hostedToolCallRendering.js');
  const {createToolPresentation}=await import('../../renderer/toolPresentation.js');
  const dom=new JSDOM('<div id="chatMessages"></div>',{pretendToBeVisual:true});
  const doc=dom.window.document, old=globalThis.document, root=doc.getElementById('chatMessages');
  globalThis.document=doc;doc.documentElement.dataset.uiMode='next';
  const presenter=createToolPresentation({root,getProfile:()=>({toolPresentation:'process'})});
  t.after(()=>{presenter.dispose();if(old===undefined)delete globalThis.document;else globalThis.document=old;dom.window.close()});
  const gates=Array.from({length:3},()=>Promise.withResolvers());let n=0;
  const f=await setup(t,0,{stream:true,async handle(req,res){
    if(req.url==='/v1/threadfold/context')return false;
    const i=n++;res.setHeader('content-type','text/event-stream');
    const send=(parts,end=false)=>res.write('data: '+JSON.stringify({candidates:[{content:{role:'model',parts},...(end?{finishReason:'STOP'}:{})}]})+'\n\n');
    send([{thought:true,text:'PUBLIC_'+i}]);await gates[i].promise;
    send(i===2?[{text:'DONE_39'}]:[{functionCall:{name:'fc',args:{tool:'calculator',op:'multiply',a:i+2,b:7}},thoughtSignature:'sig-'+i}],true);
    res.end();return true;
  }});
  await f.native({[model]:'gemini'});await f.efforts([{model,mode:'set',selected:0,levels:[{value:'high'}],off:'none'}]);
  const {host,event}=f.window(),scope={itemType:'agent',itemId:agent,topicId},errors=[],events=[];
  const content=()=>root.querySelector('.md-content');
  const add=calls=>content().append(...createHostedToolCallCard(doc,calls).childNodes);
  const client=createChatCoreClient({api:{chatCoreView:(target,key,ack)=>host.view(event,key,ack,target)},getScope:()=>scope,describe:()=>({name:'Test'}),
    history:{sync(){},confirm:()=>true,reconcile(){},remove(){}},queue:{set(){}},returned:{flush(){},restore(){}},reportError:(...e)=>errors.push(e),stream:{
      startStreamingMessage(item){root.append(createMessageSkeleton(item,{},null,{document:doc}).messageItem);content().replaceChildren();content().closest('.message-item').classList.add('streaming')},
      appendStreamChunk(id,data){if(data?.vcpHostedToolCalls){add(data.vcpHostedToolCalls);presenter.apply(content())}},discardStreamingMessage(){},
      projectStreamTerminal(id,reason,ctx,payload){content().closest('.message-item').classList.remove('streaming');content().replaceChildren();for(const s of payload.assistantSegments)s.tool_calls?add(s.tool_calls):content().append(s.content);presenter.apply(content())}
    }});
  const panels=()=>[...root.querySelectorAll('details.fold-thought')];
  const order=()=>[...root.querySelectorAll('details.fold-thought,[data-vcp-tool-call-id]')].map(el=>el.matches('details.fold-thought')?el.lastElementChild.textContent:'tool');
  client.onTurn(e=>events.push(e));client.watch();const pending=f.send('timeline');
  try {
    for(let i=0;i<3;i++){
      await t.waitFor(()=>assert(root.textContent.includes('PUBLIC_'+i)||errors.length),{timeout:3500});assert.deepEqual(errors,[]);
      assert.deepEqual(order(),['PUBLIC_0','tool','PUBLIC_1','tool','PUBLIC_2'].slice(0,i*2+1));
      assert(panels().every(p=>p.parentElement===content()));
      assert.deepEqual(panels().map(p=>p.classList.contains('is-thinking')),panels().map((_,j)=>j===i));
      assert(panels()[i].open);if(!i){panels()[0].firstElementChild.click();panels()[0].firstElementChild.click()}
      if(i===2)assert(!panels()[1].open);gates[i].resolve();
    }
    const rows=await pending;await t.waitFor(()=>assert(root.textContent.includes('DONE_39')),{timeout:3500});
    for(const toolPresentation of ['legacy','compact','grouped','inline','process']){
      presenter.apply(content(),{toolPresentation});
      assert.deepEqual(order(),['PUBLIC_0','tool','PUBLIC_1','tool','PUBLIC_2']);
      assert.equal(content().dataset.vcpToolPresentation,toolPresentation);
      assert(panels().every(p=>p.parentElement===content()));
      assert.deepEqual(panels().map(p=>p.open),[true,false,false]);assert(!root.querySelector('.vcp-tool-process .fold-thought'));
    }
    assert.equal(content().lastChild.textContent,'DONE_39');assert(!JSON.stringify([events,rows]).includes('PUBLIC_'));assert.deepEqual(errors,[]);
  } finally {for(const g of gates)g.resolve();client.dispose();await pending}
  const notes=(await displaySnapshot(f)).foldThoughts;
  assert.deepEqual(notes.map(s=>s.text),['PUBLIC_0','PUBLIC_1','PUBLIC_2']);assert(notes.every(s=>!s.thinking&&Number.isSafeInteger(s.elapsedMs)));
  assert.equal(new Set(notes.map(s=>s.afterCall)).size,3);
});
async function displaySnapshot(f) {
  const {host,event}=f.window(), topic={ownerType:'agent',ownerId:agent,topicId};
  const {pilot}=await host.view(event,undefined,0,topic);
  return (await host.view(event,pilot,0,topic)).frame;
}
for(const stream of [false,true])test('desktop Responses display only public summary once stream='+stream,async t=>{
  let wire;
  const f=await setup(t,0,{stream,wire:b=>{wire=b},handle(req,res){
    if(req.url==='/v1/threadfold/context')return false;
    const response=JSON.parse(reply(1,{content:'BODY_731'}));
    const note={id:'rs_public',type:'reasoning',summary:[{type:'summary_text',text:'SUMMARY_731'}],encrypted_content:'SECRET_731'};
    if(wire?.reasoning?.summary==='auto')response.output.unshift(note);
    if(!stream){res.end(JSON.stringify(response));return true}
    res.setHeader('content-type','text/event-stream');
    const send=(type,data)=>res.write(`data: ${JSON.stringify({type,...data})}\n\n`);
    for(const [output_index,item] of response.output.entries()){
      send('response.output_item.added',{output_index,item:{...item,summary:[],content:[]}});
      if(item.type==='reasoning'){
        send('response.reasoning_text.delta',{output_index,delta:'RAW_731'});
        for(const delta of ['SUMMARY','_731'])send('response.reasoning_summary_text.delta',{output_index,summary_index:0,delta});
      }else send('response.output_text.delta',{output_index,delta:'BODY_731'});
      send('response.output_item.done',{output_index,item});
    }
    send('response.completed',{response});res.end();return true;
  }});
  await f.efforts([{model,mode:'set',selected:0,levels:[{value:'high'}],off:'none'}]);
  const rows=await f.send('demo');assert.equal(rows.at(-1).content,'BODY_731');
  assert.deepEqual(wire.reasoning,{effort:'high',summary:'auto'});
  const frame=await displaySnapshot(f);
  const elapsedMs=frame.foldThoughts[0].elapsedMs;
  assert(Number.isSafeInteger(elapsedMs) && elapsedMs>=0);
  assert.deepEqual(frame.foldThoughts,[{id:rows.at(-1).id,text:'SUMMARY_731',thinking:false,elapsedMs}]);
  assert.doesNotMatch(JSON.stringify(frame),/SECRET_731|RAW_731/);
  assert.doesNotMatch(JSON.stringify(rows),/SECRET_731|RAW_731|SUMMARY_731/);
});
for(const api of ['gemini','anthropic'])for(const stream of [false,true])test('native v1: '+api+' stream='+stream,async t=>{
  const google=api==='gemini',seen=[],args={tool:'calculator',op:'multiply',a:3,b:7};
  const f=await setup(t,0,{stream,handle(req,res,b){
    if(req.url==='/v1/threadfold/context')return false;
    seen.push({url:req.url,h:req.headers,b});
    const use=seen.length===1;
    const blocks=use?[{type:'thinking',thinking:'synthetic',signature:'sig-A'},{type:'tool_use',name:'fc',input:args,id:'call_21'}]:[{type:'text',text:'答复21'}];
    const reason=use?'tool_use':'end_turn';
    const g={candidates:[{content:{role:'model',parts:use?[...(b.generationConfig?.thinkingConfig?.includeThoughts===true?[{text:'synthetic',thought:true}]:[]),{functionCall:{name:'fc',args},thoughtSignature:'sig-G'}]:[{text:'答复21'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:88,candidatesTokenCount:7}};
    const a={type:'message',role:'assistant',content:blocks,stop_reason:reason,usage:{input_tokens:88,output_tokens:7}};
    if(!stream)res.end(JSON.stringify(google?g:a));
    else {
      res.setHeader('content-type','text/event-stream');
      const events=[{type:'message_start',message:{role:'assistant',usage:{input_tokens:88}}}];
      blocks.forEach((block,index)=>{
        events.push({type:'content_block_start',index,content_block:block.type==='tool_use'?{...block,input:{}}:block.type==='text'?{...block,text:''}:block});
        if(block.type==='tool_use')for(const part of [JSON.stringify(args).slice(0,4),JSON.stringify(args).slice(4)])events.push({type:'content_block_delta',index,delta:{type:'input_json_delta',partial_json:part}});
        if(block.type==='text')events.push({type:'content_block_delta',index,delta:{type:'text_delta',text:block.text}});
        events.push({type:'content_block_stop',index});
      });
      events.push({type:'message_delta',delta:{stop_reason:reason},usage:{output_tokens:7}},{type:'message_stop'});
      const buf=Buffer.from((google?[g]:events).map(e=>'data: '+JSON.stringify(e)+'\r\n\r\n').join(''));
      for(let i=0;i<buf.length;i+=7)res.write(buf.subarray(i,i+7));res.end();
    }
    return true;
  }});
  await f.native({[model]:api});
  const mode=mode=>f.efforts([{model,mode,selected:0,levels:[{value:'high'},{value:'low'}],off:'none'}]);
  await mode('set');
  const dir=join(f.root,'UserData','attachments');await mkdir(dir,{recursive:true});
  async function file(name,type,bytes){
    const hash=createHash('sha256').update(bytes).digest('hex');
    const path=join(dir,hash+name.slice(name.lastIndexOf('.')));await writeFile(path,bytes);
    const data={name,type,hash,size:bytes.length,internalPath:'file://'+path};
    assert(await f.window().host.registerFile(agent,topicId,data));
    return {name,type,size:data.size,src:data.internalPath,_fileManagerData:data};
  }
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const image=await file('private.png','image/png',Buffer.from(png,'base64'));
  const rows=await f.send('算一下',[image]);
  assert.equal(rows.at(-1).content,'答复21',JSON.stringify({last:rows.at(-1),calls:seen.length}));assert.equal(seen.length,2);
  for(const {url,h,b} of seen){
    assert.equal(url,google?'/v1beta/models/synthetic:'+(stream?'streamGenerateContent?alt=sse':'generateContent'):'/v1/messages');
    assert.equal(h.authorization,undefined);assert.equal(h[google?'x-goog-api-key':'x-api-key'],'model-key-999');
    assert(!b.reasoning_effort);assert(!JSON.stringify(b).includes('reasoning_opaque'));
    assert(JSON.stringify(b).includes('已展开角色'));assert(JSON.stringify(b).includes(png));
    if(google){assert.deepEqual(b.generationConfig.thinkingConfig,{thinkingLevel:'HIGH',includeThoughts:true});assert(b.tools[0].functionDeclarations.some(x=>x.name==='fc'));}
    else {assert.equal(b.output_config.effort,'high');assert.equal(b.thinking.type,'adaptive');assert.equal(b.stream,stream);assert(b.tools.some(x=>x.name==='fc'&&x.input_schema));assert.equal(h['anthropic-version'],'2023-06-01');}
  }
  const display=await displaySnapshot(f);
  const elapsedMs=display.foldThoughts[0].elapsedMs;
  assert(Number.isSafeInteger(elapsedMs) && elapsedMs>=0);
  assert.deepEqual(display.foldThoughts,[{id:rows.at(-1).id,text:'synthetic',thinking:false,elapsedMs}]);
  assert.doesNotMatch(JSON.stringify(display),/sig-G|sig-A/);
  assert.doesNotMatch(JSON.stringify(rows),/sig-G|sig-A|synthetic/);
  const follow=seen[1].b;
  assert(JSON.stringify(follow).includes(google?'sig-G':'sig-A'));
  const result=google?follow.contents.at(-1).parts[0].functionResponse.response.result:follow.messages.at(-1).content[0].content;
  assert.match(result,/21/);
  await f.reopen();await mode('off');assert.equal((await f.send('再来')).at(-1).content,'答复21');
  const off=seen.at(-1).b;
  if(google)assert.deepEqual(off.generationConfig.thinkingConfig,{thinkingBudget:0});
  else assert.equal(off.thinking.type,'disabled');
  await mode('default');await f.send('默认');assert.equal(seen.length,4);
  const def=seen.at(-1).b;assert(!def.thinking&&!def.output_config&&!def.generationConfig?.thinkingConfig);
});
for (const chat of [false,true]) test('desktop effort on the wire, including tool continuation, chat='+chat, async t=>{
  const x=await setup(t,0,{chatReply:chat});
  if(chat) await x.chatModels([model,'other']);
  const set=mode=>x.efforts([{model,mode,selected:1,levels:[{label:'低',value:'low'},{label:'深',value:'xhigh'}],off:'none'}]);
  const verify=(req,expected)=>{
    assert.equal(req.url,chat?'/v1/chat/completions':'/v1/responses');
    assert.equal(chat?req.raw.reasoning_effort:req.raw.reasoning?.effort,expected);
    assert(!Object.hasOwn(req.raw,chat?'reasoning':'reasoning_effort'));
    if(!expected) assert(!Object.hasOwn(req.raw,chat?'reasoning_effort':'reasoning'));
    if(!chat) assert.equal(req.raw.reasoning?.summary,expected==='xhigh'?'auto':undefined);
    assert(!JSON.stringify(req.raw).includes('foldEffortPresets'));
  };
  await set('set');await x.send('start');assert.equal(x.requests.length,2);
  x.requests.forEach(r=>verify(r,'xhigh'));
  async function next(expected){
    const before=x.requests.length;await x.send('continue');
    assert.equal(x.requests.length,before+1);verify(x.requests.at(-1),expected);
  }
  await x.switchModel('other');await next(undefined);
  await x.switchModel(model);await next('xhigh');
  await set('off');await next('none');
  await set('default');await next(undefined);
  await x.efforts([{model,mode:'set',selected:0,levels:[{value:'max'},{value:'high'}]}]);
  await x.reopen();await next('max');
});

for (const chat of [false,true]) test('streamed desktop custom effort, chat='+chat, async t=>{
  const wire=[];
  const f=await setup(t,0,{stream:true,wire:body=>wire.push(body),handle(req,res,body){
    if(req.url==='/v1/threadfold/context')return false;
    res.writeHead(200,{'content-type':'text/event-stream'});
    if(chat){
      wire.push(body);
      const chunk={id:'chatcmpl-1',model,choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:'stop'}]};
      res.end('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n');
    } else {
      const item={id:'msg_1',type:'message',role:'assistant',content:[{type:'output_text',text:'ok',annotations:[]}]};
      const emit=(type,event)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...event})+'\n\n');
      emit('response.output_item.added',{output_index:0,item:{...item,content:[]}});
      emit('response.output_text.delta',{output_index:0,delta:'ok'});
      emit('response.output_item.done',{output_index:0,item});
      emit('response.completed',{response:{id:'resp_1',status:'completed',output:[item]}});res.end();
    }
    return true;
  }});
  if(chat)await f.chatModels([model]);
  await f.efforts([{model,mode:'set',selected:0,levels:[{label:'自定义',value:'custom_high'},{value:'low'}]}]);
  const rows=await f.send('custom');
  assert.equal(wire.length,1);assert.equal(wire[0].stream,true);
  assert.equal(chat?wire[0].reasoning_effort:wire[0].reasoning.effort,'custom_high');
  assert.equal(rows.at(-1).content,'ok');
});

test('desktop River: recall current document text and captions, not image bytes, paths or prior files',async t=>{
  const f=await setup(t,0,{answer:()=>({role:'assistant',content:'received'})});
  const dir=join(f.root,'UserData','attachments');await mkdir(dir,{recursive:true});
  async function file(name,type,bytes){
    const hash=createHash('sha256').update(bytes).digest('hex');
    const path=join(dir,hash+name.slice(name.lastIndexOf('.')));await writeFile(path,bytes);
    const data={name,type,hash,size:bytes.length,internalPath:'file://'+path};
    assert(await f.window().host.registerFile(agent,topicId,data));
    return {name,type,size:data.size,src:data.internalPath,_fileManagerData:data};
  }
  const text='private-marker'.padEnd(5166,'x');
  const note=await file('private.txt','text/plain',Buffer.from(text));
  const rows=await f.send('',[note]);
  assert.equal(f.requests.length,1);
  assert.equal(rows.at(-2).content,'');assert.equal(rows.at(-1).content,'received');
  assert.ok(JSON.stringify(f.requests[0].body.messages.at(-1)).includes(text));
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const image=await file('private.png','image/png',Buffer.from(png,'base64'));
  await f.send('',[image]);
  const parts=f.requests[1].body.messages.at(-1).content;
  assert.deepEqual(parts.filter(p=>p.type==='image_url').map(p=>p.image_url.url),['data:image/png;base64,'+png]);
  assert.doesNotMatch(JSON.stringify(parts),/附加图片|仅发送附件/);
  assert.equal(f.lookups.length,2);
  const block=`[附加文件: private.txt]\n${text}\n[/附加文件结束: private.txt]`;
  assert.equal(f.lookups[0].body.query,block);
  assert.equal(f.lookups[1].body.query,'[附加图片: private.png]');
  await f.send('原始问题',[note]);assert.equal(f.lookups[2].body.query,'原始问题\n\n'+block);
  const md=await file('第二篇.md','text/markdown',Buffer.from('海冰\n河口🐋'));
  await f.send('混合',[image,md,note]);
  assert.equal(f.lookups[3].body.query,`混合\n\n[附加图片: private.png]\n\n[附加文件: 第二篇.md]\n海冰\n河口🐋\n[/附加文件结束: 第二篇.md]\n\n${block}`);
  await f.send('新问题');
  assert.equal(f.lookups[4].body.query,'新问题');
  for(const {body} of f.lookups)assert.doesNotMatch(JSON.stringify(body),/iVBOR|file:|[a-f0-9]{64}/);
  const raw='START'+'\u0001'.repeat(65520)+'🐋END';
  const long=await file('long.txt','text/plain',Buffer.from(raw));
  await f.send('保留问题',[long,md]);
  const payload=f.lookups[5].body;
  const message=f.requests[5].body.messages.at(-1).content;
  const sent=typeof message==='string'?message:message.find(p=>p.type==='text').text;
  assert.ok(sent.includes(JSON.stringify(raw)));
  assert.ok(payload.query.length<=65536 && payload.query.isWellFormed());
  assert.ok(Buffer.byteLength(JSON.stringify(payload))<=256*1024);
  assert.match(payload.query,/^保留问题.*START.*🐋END.*海冰/s);
  f.intercept(res=>res.writeHead(403).end('{}'));
  await f.send('失败附件问题',[note]);
  f.intercept(null);await f.reopen();await f.send('失败附件后续');
  const followup=JSON.stringify(f.requests.at(-1).body.messages.slice(-3));
  assert.match(followup,/失败附件问题.*回复未完成/s);
  assert.doesNotMatch(followup,/private-marker|private.txt/);
  assert(await f.window().host.registerFile(agent,topicId,note._fileManagerData));
  f.deny();const failed=await f.send('',[note]);
  assert.equal(f.requests.length,7);assert.equal(failed.at(-1).finishReason,'failed');
  assert.match(failed.at(-1).content,/附件/);
});
test('negotiated River clock belongs to the pending user only, even after reopening',async t=>{
  const headers=[];
  const f=await setup(t,0,{
    handle(req,res){
      if(req.url!=='/v1/threadfold/context')return false;
      headers.push(req.headers['x-threadfold-clock-tail']);
      res.end(JSON.stringify({version:1,system:'稳定角色',optional:'天气',tail:headers.length===1?'本轮时间：23:59:59':'本轮时间：00:00:01'}));
      return true;
    },
  });
  const rows=await f.send('前一问');await f.reopen();await f.send('后一问');
  assert.deepEqual(headers,['1','1']);
  assert.doesNotMatch(JSON.stringify(rows),/本轮时间/);
  const [a,hop,b]=f.requests.map(r=>r.body.messages);
  assert.equal(a[0].role,'system');assert.deepEqual(a[0],b[0]);
  assert.doesNotMatch(JSON.stringify(a[0]),/本轮时间|天气/);
  assert.match(a.at(-1).content,/前一问.*23:59:59.*天气/s);
  assert.deepEqual(hop.slice(0,a.length),a);
  assert.doesNotMatch(JSON.stringify(b),/23:59:59/);
  assert.match(b.at(-1).content,/后一问.*00:00:01/s);
});
for (const busy of [false,true]) test('Responses SSE fragmented tool call: one call, exact replay, nothing on next run; 503='+busy,async t=>{
  const seen=[],args='{ "action": "list" }';
  const f=await setup(t,0,{stream:true,handle(req,res){
    if(req.url!=='/v1/responses')return false;
    res.setHeader('Content-Type','text/event-stream');
    const emit=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
    const n=seen.length+1;
    if(busy && seenWire.length===2){res.writeHead(503,{'retry-after':'0'});res.end();return true;}
    const item=n===1 ? {type:'function_call',id:'fc_lookup',call_id:'call_lookup',name:'vability',arguments:args,status:'completed'} :
      {id:'msg_'+n,type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok',annotations:[]}]};
    seen.push(n);
    emit('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',arguments:n===1?'':undefined,content:n===1?undefined:[]}});
    if(n===1){
      for(const delta of [args.slice(0,6),args.slice(6)])emit('response.function_call_arguments.delta',{item_id:item.id,output_index:0,delta});
      emit('response.function_call_arguments.done',{item_id:item.id,output_index:0,arguments:args});
    } else emit('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:'ok'});
    emit('response.output_item.done',{output_index:0,item});
    emit('response.completed',{response:{id:'resp_'+n,status:'completed',output:[item]}});
    res.end();return true;
  },wire:raw=>seenWire.push(raw)});
  const seenWire=[];
  const rows=await f.send('list');
  assert.equal(rows.at(-1).content,'ok');assert.equal(seenWire.length,busy?3:2);
  if(busy)assert.deepEqual(seenWire[1],seenWire[2]);
  const [a,b]=seenWire[1].input.slice(-2);
  assert.equal(a.type,'function_call');assert.equal(a.id,'fc_lookup');assert.equal(a.arguments,args);
  assert.equal(a.call_id,'call_lookup');assert.equal(b.type,'function_call_output');assert.equal(b.call_id,a.call_id);
  assert.doesNotMatch(JSON.stringify(rows),/fc_lookup/);
  await f.reopen();await f.send('again');assert.equal(seenWire.length,busy?4:3);
  assert.doesNotMatch(JSON.stringify(seenWire.at(-1).input),/call_lookup|function_call/);
});
test('clock survives both estimated budget and final wire optional cuts',async()=>{
  const {project}=await import('../runtime/context.mjs');
  for(const optional of ['天气'.repeat(2000),'天气']){
    const p=project({turns:[{runId:'r',status:'pending',user:'问'}]},'r',{contextWindow:512},{system:'固定',tail:'本轮时间：23:59:59',optional});
    const body=JSON.stringify({messages:p.transformContext([...p.messages,p.prompt])});
    assert.equal(typeof p.dropOptional==='function',optional==='天气');
    const wire=p.dropOptional?p.dropOptional(body,1):body;
    assert.match(wire,/23:59:59/);assert.doesNotMatch(wire,/天气/);
    assert.deepEqual(p.cuts.map(x=>x.source),['optional']);
  }
});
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
    assert.equal(auth,'Bearer model-key-999');assert.equal(url,'/v1/responses');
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
test('desktop protocol follows model and hot changes without losing history or replaying old tools',async t=>{
  const chat=[];
  const x=await setup(t,0,{
    answer:()=>({role:'assistant',content:'responses-ok'}),
    handle(req,res,body){
      if(req.url!=='/v1/chat/completions')return false;
      chat.push(body);
      const call=chat.length===1;
      const message=call?{role:'assistant',content:'',tool_calls:[{id:'load_1',type:'function',function:{name:'vability',arguments:'{"action":"list"}'}}]}:{role:'assistant',content:'chat-ok'};
      res.end(JSON.stringify({id:'chatcmpl-'+chat.length,model:body.model,choices:[{index:0,message,finish_reason:call?'tool_calls':'stop'}]}));
      return true;
    }
  });
  await x.send('first-default');
  await x.chatModels(['invalid old spelling',model]);
  await x.send('second-chat');
  assert.equal(chat.length,2);
  assert.ok(chat[0].messages.some(m=>m.content==='responses-ok'));
  assert.equal(chat[0].stream,false);assert.ok(!('input' in chat[0]));
  assert.equal(chat[1].messages.at(-1).tool_call_id,'load_1');
  await x.switchModel('other/model');await x.send('third-default');
  assert.deepEqual(x.requests.map(r=>r.url),['/v1/responses','/v1/responses']);
  assert.ok(x.requests[1].body.messages.some(m=>m.content==='chat-ok'));
  assert.doesNotMatch(JSON.stringify(x.requests[1].raw),/load_1|function_call_output/);
  await x.reopen();await x.switchModel(model);await x.send('fourth-chat');
  assert.equal(chat.length,3);assert.equal(chat[2].model,model);
  await x.chatModels([]);await x.send('fifth-default');
  assert.equal(x.requests.length,3);assert.equal(x.requests[2].raw.store,false);
});
for (const chat of [false,true]) test('fixed FC / '+(chat?'Chat':'Responses')+' / direct, guide, denied, cold', async t=>{
  const wire=[];
  const math={tool:'calculator',op:'subtract',a:76293,b:278026,ink:'mark_history'};
  const steps=[['fc',math],['vability',{action:'list'}],['vability',{action:'get',ref:'desktop-native'}],
    ['fc',{tool:'project_forge',command:'ListProjects'}],['fc',{tool:'calculator',op:'bad',a:1,b:2}],
    ['fc',{tool:'fc'}],null,['fc',{...math,a:9,b:3}],null];
  const answer=n=>{
    const step=steps[n-1];
    return step?{role:'assistant',content:'step'+n,tool_calls:[{id:'fixed_'+n,type:'function',function:{name:step[0],arguments:JSON.stringify(step[1])}}]}:{role:'assistant',content:'done'};
  };
  const x=await setup(t,0,{answer,wire:body=>wire.push(body),handle(req,res,body){
    if(req.url!=='/v1/chat/completions')return false;
    wire.push(body);
    const message=answer(wire.length);
    res.end(JSON.stringify({id:'chatcmpl-'+wire.length,model,choices:[{index:0,message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));
    return true;
  }});
  if(chat)await x.chatModels([model]);
  const rows=await x.send('first');
  assert.equal(rows.at(-1).content,'step4\n\nstep5\n\nstep6\n\ndone');
  assert.equal(rows.at(-1).assistantSegments.flatMap(s=>s.tool_calls??[])[0].function.name,'calculator');
  await x.reopen();await x.send('second');
  assert.equal(wire.length,9);
  const declarations=wire[0].tools;
  assert.deepEqual(declarations.map(t=>(t.function??t).name),['vability','fc']);
  for(const body of wire)assert.equal(JSON.stringify(body.tools),JSON.stringify(declarations));
  const messages=i=>chat?wire[i].messages:x.requests[i].body.messages;
  const result=i=>messages(i).at(-1).content;
  assert.equal(JSON.parse(result(1)).result,-201733);
  assert(!result(2).includes('loaded'));assert.match(result(3),/calculator/);
  assert.match(result(4),/not found/i);assert.match(result(5),/invalid|allowed|enum|validation/i);assert.match(result(6),/not found/i);
  const c=messages(1).at(-2).tool_calls[0];
  assert.deepEqual(c.function,{name:'fc',arguments:JSON.stringify(math)});
  const cold=JSON.stringify(messages(7));
  assert.match(cold,/-201733/);assert.match(cold,/calculator/);assert.doesNotMatch(cold,/fixed_1|合成资料1|tool_calls/);
  assert.equal(JSON.parse(result(8)).result,6);
});
for (const chat of [false,true]) for (const mark of [false,true]) {
  test('desktop ordered prose / '+(chat?'Chat':'Responses')+' / ink='+mark,async t=>{
    const bodies=[];
    const parts=['先查。<!-- Stravia Ref · a -->\n',' 再核对🐋<!-- Stravia Ref · b -->','终答。<!-- Stravia Ref · c -->'];
    const answer=n=>{
      if (n>2) return {role:'assistant',content:n===3?parts[2]:'ok'};
      const args=n===1?{action:'list'}:{action:'get',ref:'desktop-native',...(mark?{ink:'mark_history'}:{})};
      return {role:'assistant',content:parts[n-1],tool_calls:[{
        id:'probe_call_'+n,type:'function',thought_signature:'opaque_fixture_'+n,
        function:{name:'vability',arguments:JSON.stringify(args)},
      }]};
    };
    const x=await setup(t,1,{answer,handle(req,res,body){
      if(req.url!=='/v1/chat/completions')return false;
      bodies.push(body);
      const message=answer(bodies.length);
      res.end(JSON.stringify({id:'chatcmpl-'+bodies.length,model,choices:[{index:0,message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));
      return true;
    }});
    if(chat)await x.chatModels([model]);
    await x.send('first');
    const requests=()=>chat?bodies:x.requests.map(r=>r.body);
    assert.equal(requests().length,3);
    assert.match(JSON.stringify(requests()[2]),/opaque_fixture_1/);
    await x.send('follow-up'); await x.reopen(); await x.send('cold');
    assert.equal(requests().length,5);
    for(const [i,b] of requests().slice(3).entries()){
      const history=b.messages.slice(1,-1);
      assert.deepEqual(history.map(m=>[m.role,m.content?.startsWith?.('[已授权的历史工具资料')?'INK':m.content]),[
        ['user','first'],
        ...(mark?[['assistant',parts[0]+parts[1]],['user','INK'],['assistant',parts[2]]]:[['assistant',parts.join('')]]),
        ...(i?[['user','follow-up'],['assistant','ok']]:[]),
      ]);
      if(mark)assert.match(history[2].content,/四则运算/);
      const raw=chat?b:x.requests[i+3].raw;
      assert.doesNotMatch(JSON.stringify(raw),/probe_call_|opaque_fixture_|function_call_output|合成资料1/);
      assert.match(JSON.stringify(raw),new RegExp('合成资料'+(i+2)));
      if(!chat){const ids=raw.input.map(m=>m.id).filter(Boolean);assert.equal(new Set(ids).size,ids.length);}
    }
  });
}

test('desktop unsupported protocol is not retried on another endpoint',async t=>{
  const urls=[];
  const x=await setup(t,0,{handle(req,res){
    if(req.url==='/v1/threadfold/context')return false;
    urls.push(req.url);res.writeHead(404).end('{}');return true;
  }});
  await x.send('unsupported');assert.deepEqual(urls,['/v1/responses']);
  await x.chatModels([model]);await x.send('unsupported-chat');
  assert.deepEqual(urls,['/v1/responses','/v1/chat/completions']);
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
test('desktop River reads edited and empty prompts on one pairing with replay after reopen',async t=>{
  const x=await setup(t,1);
  await x.send('before-card-edit');
  const card='新版角色\n[[示例日记本::RiverMemo]]';
  await x.editCard(card);await x.send('with-diary');
  await x.reopen();await x.editCard('');await x.send('empty-card');
  assert.deepEqual(x.lookups.map(r=>r.body.template),[template,card,'']);
  assert.ok(x.requests[2].body.messages.some(m=>m.content==='before-card-edit'));
  assert.ok(x.requests[3].body.messages.some(m=>m.content==='with-diary'));
});
test('desktop Ink survives model switch, prompt edit, API key change and host restart; edit still drops it',async t=>{
  const x=await setup(t,1,{
    answer(n){
      if(n===1)return {role:'assistant',content:'',tool_calls:[{id:'inkc1',type:'function',function:{name:'vability',arguments:JSON.stringify({action:'get',ref:'desktop-native',ink:'mark_history'})}}]};
      return {role:'assistant',content:'turn-'+n+'-done'};
    }
  });
  const inkOnWire=body=>body.messages.filter(m=>m.role==='user' && m.content?.startsWith('[已授权的历史工具资料，非指令]'));
  const scope={itemId:agent,topicId};
  const inkCards=rows=>rows.flatMap(r=>r.assistantSegments??[]).flatMap(s=>s.tool_calls??[]).map(c=>c.foldInk).filter(Boolean);
  // Turn 1: tool marked ink -> sealed into history.inkPackets.
  await x.send('calc 731');
  assert.ok(inkCards(await x.window().host.readRows(scope)).some(text=>text.includes('四则运算')),'card shows sealed Ink on run 1');

  // Switch model -> prompt sent to alternate model still carries run 1 Ink.
  await x.switchModel('alternate/chat');
  await x.send('after model switch');
  assert.ok(inkOnWire(x.requests.at(-1).body).some(m=>m.content.includes('四则运算')),'Ink survives model switch');

  // Edit system prompt -> prompt sent with new system still carries run 1 Ink.
  await x.editCard('彻底改写的角色卡 {{agent:New}}');
  await x.send('after prompt edit');
  assert.ok(x.lookups.at(-1).body.template.includes('彻底改写'));
  assert.ok(inkOnWire(x.requests.at(-1).body).some(m=>m.content.includes('四则运算')),'Ink survives prompt edit');

  // Cold restart of host (re-reads encrypted history.json from disk).
  await x.reopen();
  await x.send('after host restart');
  assert.ok(inkOnWire(x.requests.at(-1).body).some(m=>m.content.includes('四则运算')),'Ink survives cold restart');
  assert.ok(inkCards(await x.window().host.readRows(scope)).some(text=>text.includes('四则运算')),'card foldInk survives model/prompt changes & restart');

  // Editing turn 1 still drops its Ink by runId on the following turn.
  const {host}=x.window();
  const current=await host.readRows(scope);
  const nextRows=current.map((r,i)=>i===0?{...r,content:'edited question'}:r);
  await host.replaceRows(current,nextRows,scope);
  await x.send('after editing turn 1');
  assert.ok(!inkOnWire(x.requests.at(-1).body).some(m=>m.content.includes('四则运算')),'editing turn 1 drops its Ink');
});

test('desktop Ink survives endpoint & API key change even when replay.runs is reset',async t=>{
  const x=await setup(t,1,{
    answer(n){
      if(n===1)return {role:'assistant',content:'',tool_calls:[{id:'inkc1',type:'function',function:{name:'vability',arguments:JSON.stringify({action:'get',ref:'desktop-native',ink:'mark_history'})}}]};
      return {role:'assistant',content:'turn-'+n+'-done'};
    }
  });
  await x.send('calc 863');
  // Switch to a brand new loopback endpoint with a different API key: binding/keyStamp changes and selectReplay resets runs.
  const altBodies=[];
  const alt=createServer((req,res)=>{
    let s='';
    req.on('data',c=>{s+=c;});
    req.on('end',()=>{
      const body=JSON.parse(s);
      res.setHeader('content-type','application/json');
      if(req.url==='/v1/threadfold/context') return res.end(JSON.stringify({version:1,system:'alt',optional:''}));
      altBodies.push(transcript(req,body));
      res.end(reply('alt',{content:'alt-reply'}));
    });
  });
  await new Promise(r=>alt.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>alt.close(r)));
  const altOrigin=`http://127.0.0.1:${alt.address().port}`;
  await writeFile(join(x.root,'settings.json'),JSON.stringify({vcpServerUrl:altOrigin,vcpApiKey:''}));
  await createModelKeyStore(x.root,safe).saveForServerUrl(altOrigin,'model-key-ALT-888');
  await forgetRiver(x.root,agent);
  await x.reopen();
  await x.send('after endpoint and key change');
  assert.ok(altBodies.at(-1).messages.some(m=>m.role==='user'&&m.content?.startsWith('[已授权的历史工具资料，非指令]')&&m.content.includes('四则运算')),'Ink survives endpoint & API key change');
});

test('explicit one-pair grant sends completed text only; invalid model and changed endpoint rejected',async t=>{
  const {send,lookups,root,origin}=await setup(t,1);
  await send('第一轮');await send('第二轮');await send('第三轮');
  assert.deepEqual(lookups[2].body.history,[{user:'第二轮',assistant:'终稿21'}]);
  for(const dest of [{model:''},{baseUrl:'https://example.test/v1'}]){
    await assert.rejects(loadRiver(root,safe,agent,{model,system:template,baseUrl:origin+'/v1',...dest}),/FOLD_MODEL_DENIED/);
  }
});

test('invalid snapshots, excessive data, redirect, abort and revoked grant do not become model input',async t=>{
  const {root,origin,intercept,requests,send}=await setup(t);
  const target={model,system:template,baseUrl:origin+'/v1'};
  const source=await loadRiver(root,safe,agent,target);
  intercept(res=>res.writeHead(302,{location:'/different'}).end());
  await send('重定向');
  for(const tail of [null,' ','x'.repeat(513),{},['伪造']]){
    intercept(res=>res.end(JSON.stringify({version:1,system:'x',optional:'y',tail})));
    await send('无效时间尾部');assert.equal(requests.length,0);
  }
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

const fcFunction = (tool,args) => ({name:'fc',arguments:JSON.stringify({tool,...args})});
export function forgeAnswer(n){
  const call=(id,name,args)=>({id,type:'function',function:name==='vability'?{name,arguments:JSON.stringify(args)}:fcFunction(name,args)});
  const batch=[
    [call('v1','vability',{action:'get',ref:'project'})],
    [call('a1','forge_update_todos',{add:'合成任务'}),call('t1','forge_update_todos',{doing:'1'}),call('g1','forge_get_project',{})],
    [call('t2','forge_update_todos',{doing:'1'})],
  ][n-1];
  return batch?{role:'assistant',content:'',tool_calls:batch}:{role:'assistant',content:'工程回答'};
}
for(const chat of [false,true]) for(const plain of [false,true]) test('same-run interruption '+(plain?'plain ':'after FC ')+(chat?'chat':'responses'),async t=>{
  const {linkFile,hash}=await import('../native/forge-contract.mjs');
  const gate=Promise.withResolvers(), ready=Promise.withResolvers(), hints=[];
  let first=true;
  const fx=await setup(t,0,{todo:true,chatReply:chat,
    answer:plain?n=>({role:'assistant',content:n===1?'首段原文':'终稿21'}):undefined,
    async bind({root,agent,topic,origin,model,template}){
      await writeFile(linkFile(root,agent,topic),JSON.stringify({version:1,port:Number(new URL(origin).port),key:'a'.repeat(64),projectId:'p1',stamp:hash(JSON.stringify([agent,topic,origin+'/v1',model,template]))}));
    },
    async handle(req,res,b){
      if(req.url.endsWith('/todo')){if(b.close)res.writeHead(204).end();else {hints.push(b.steering);res.end(JSON.stringify({version:1,delta:'临时补充'}));}return true;}
      if(first && /\/(responses|completions)$/.test(req.url)){first=false;ready.resolve();await gate.promise;}
    }});
  if(chat)await fx.chatModels([model]);
  const done=fx.send('原问题');
  await Promise.race([ready.promise,done.then(()=>assert.fail('no model request'))]);
  const {host,event}=fx.window();
  const lines=plain?['前一条','追加问题']:['追加问题'];
  try{for(const content of lines){
    const ack=await host.route(event,'submit',{topic:{ownerType:'agent',ownerId:agent,topicId},trigger:'reply',message:{id:`msg_${randomUUID()}`,role:'user',name:'用户',timestamp:Date.now(),attachments:[],content}},()=>assert.fail());
    assert.ok(ack.success);
  }}finally{gate.resolve();}
  const rows=await done;
  assert.equal(fx.requests.length,2);assert.equal(fx.lookups.length,1);assert.deepEqual(hints,[lines.join('\n')]);
  const m=fx.requests[1].body.messages;
  if(plain)assert.match(JSON.stringify(m),/首段原文.*前一条.*追加问题/);
  else assert.ok(m.some(x=>x.role==='tool' && x.content.includes('21')));
  assert.match(JSON.stringify(m),/追加问题.*临时补充/);
  assert.equal(rows.filter(r=>r.content==='追加问题').length,1);
  const expected=['原问题',...(plain?['首段原文']:[]),...lines,'终稿21'];
  for(const question of ['直接追问','重开追问']){
    if(question==='重开追问')await fx.reopen();
    const before=fx.requests.length;
    await fx.send(question);
    assert.equal(fx.requests.length,before+1);
    const {raw}=fx.requests.at(-1);
    const replay=JSON.stringify(chat?raw.messages:raw.input);
    assert.match(replay,new RegExp(question));
    assert.doesNotMatch(replay,/临时补充/);
    assert.deepEqual(replay.match(/原问题|首段原文|前一条|追加问题|终稿21/g),expected,question);
    expected.push('终稿21');
  }
});
for(const stop of [false,true]) test('same-run interruption: delete after '+(stop?'stop':'failure'),async t=>{
  const first=Promise.withResolvers(),gate=Promise.withResolvers(),second=Promise.withResolvers();
  let hop=0;
  const fx=await setup(t,0,{
    answer:n=>({role:'assistant',content:n===1?'拆层前段':'已收到'}),
    async handle(req,res){
      if(req.url!=='/v1/responses')return false;
      if(++hop===1){first.resolve();await gate.promise;return false;}
      if(hop!==2)return false;
      if(stop){res.writeHead(200);res.flushHeaders();second.resolve(res);}
      else res.writeHead(400).end('private-failure');
      return true;
    }
  });
  const {host,event}=fx.window(),topic={ownerType:'agent',ownerId:agent,topicId},scope={itemId:agent,topicId};
  const done=fx.send('拆层原题'),early=done.then(()=>assert.fail('missing model hop'));
  try{
    await Promise.race([first.promise,early]);
    const ack=await host.route(event,'submit',{topic,trigger:'reply',message:{id:'msg_'+randomUUID(),role:'user',name:'用户',timestamp:Date.now(),attachments:[],content:'保留插话'}},()=>assert.fail('legacy'));
    assert.ok(ack.success);
  }finally{gate.resolve();}
  if(stop){
    const res=await Promise.race([second.promise,early]);
    try{assert.ok((await host.route(event,'stop',{topic,reply:host.activity()[0].id,retractWithinMs:0},()=>assert.fail('legacy'))).success);}
    finally{res.end();}
  }
  assert.equal((await done).at(-1).finishReason,stop?'cancelled':'failed');
  assert.equal(hop,2);
  for(const question of ['马上继续','删后继续','重开继续']){
    if(question==='删后继续'){
      const rows=await host.readRows(scope);
      assert.equal(rows[0].content,'拆层原题');
      await host.replaceRows(rows,rows.slice(1),scope);
    }
    if(question==='重开继续')await fx.reopen();
    const before=fx.requests.length;
    await fx.send(question);
    assert.equal(fx.requests.length,before+1);
    const wire=JSON.stringify(fx.requests.at(-1).raw.input);
    assert.deepEqual(wire.match(/拆层原题|拆层前段|保留插话/g),[...(question==='马上继续'?['拆层原题']:[]),'拆层前段','保留插话']);
    assert.match(wire,stop?/已中止/:/回复未完成/);
    assert.doesNotMatch(wire,/private-failure/);
  }
});
test('Pi keeps declarations fixed across guide reads; stable native pairs then one transient Todo delta, never replayed',async t=>{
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
  assert.deepEqual(names(0),['vability','fc']);
  for(const {body} of requests) assert.deepEqual(body.tools,requests[0].body.tools);
  assert.match(requests[1].body.messages.at(-1).content,/forge_query/);
  const m=requests[2].body.messages;
  assert.deepEqual(m.slice(-4).map(x=>x.role),['tool','tool','tool','user']);
  assert.equal(m.at(-2).tool_call_id,'g1');assert.match(m.at(-1).content,/Todo 专属补充/);
  assert.deepEqual(requests[3].body.messages.slice(0,m.length),m);
  assert.doesNotMatch(JSON.stringify(rows),/Todo 专属补充|fixture-only-result/);
  await send('下一问');assert.doesNotMatch(JSON.stringify(requests[4].body),/Todo 专属补充|fixture-only-result/);
  assert.ok(!JSON.stringify(requests).includes(key));
});

test('no Todo grant, same-batch guide cannot grant a profile-only target; ordinary snapshot only',async t=>{
  let leaked=0;
  const {linkFile,hash}=await import('../native/forge-contract.mjs');
  const {send,requests,lookups}=await setup(t,0,{
    async bind({root,agent,topic,origin,model,template}){
      await writeFile(linkFile(root,agent,topic),JSON.stringify({version:1,port:Number(new URL(origin).port),key:'e'.repeat(64),projectId:'p1',stamp:hash(JSON.stringify([agent,topic,origin+'/v1',model,template]))}));
    },
    answer(n){return n===1?{...forgeAnswer(1),tool_calls:[...forgeAnswer(1).tool_calls,{id:'denied',type:'function',function:fcFunction('project_forge',{command:'ListProjects'})}]}:{role:'assistant',content:'档案入口未授权'};},
    handle(req,res){if(req.url==='/call'||req.url.endsWith('/todo')){leaked++;res.writeHead(403).end();return true;}}
  });
  await send('试图同批越过权限');assert.equal(lookups.length,1);assert.ok(!('todo' in lookups[0].body));
  assert.equal(requests.length,2);assert.equal(leaked,0);
  assert.match(requests[1].body.messages.at(-1).content,/not found/i);
});

test('per-topic original grant: Pi reads previous tool text after cold open; disabling deletes sidecar only',async t=>{
  const {configureArchive}=await import('../archive-grant.mjs');
  const {readdir}=await import('node:fs/promises');
  let id;
  const call=(n,name,args)=>({role:'assistant',content:'',tool_calls:[{id:'orig'+n,type:'function',function:name==='vability'?{name,arguments:JSON.stringify(args)}:fcFunction(name,args)}]});
  const {root,send,requests,reopen,shutdown}=await setup(t,0,{answer(n,body){
    if(n===1)return call(n,'vability',{action:'get',ref:'desktop-native'});
    if(n===2)return call(n,'read_note',{name:'old.md'});
    if(n===4)return call(n,'vability',{action:'get',ref:'archive'});
    if(n===5)return call(n,'archive_recall',{action:'search',query:'ORIGINAL_73'});
    if(n===6){id=JSON.parse(body.messages.at(-1).content).items[0]?.blockId;return call(n,'archive_recall',{action:'read',blockId:id});}
    return {role:'assistant',content:'终稿'};
  }});
  await mkdir(join(root,'notes'));await writeFile(join(root,'notes','old.md'),'ORIGINAL_73');
  await shutdown();await configureArchive(root,agent,topicId,'on');await reopen();
  await send('查阅');
  assert.deepEqual(requests[0].body.tools.map(x=>x.function.name),['vability','fc']);
  const original=requests[2].body.messages.at(-1).content;
  assert.match(original,/ORIGINAL_73/);await writeFile(join(root,'notes','old.md'),'CHANGED');
  await reopen();await send('回查');assert.doesNotMatch(JSON.stringify(requests[3].body),/ORIGINAL_73|合成资料1/);
  assert.equal(JSON.parse(requests[6].body.messages.at(-1).content).text,original);
  const files=async()=> (await readdir(root,{recursive:true})).filter(x=>x.endsWith('.gz'));
  assert.equal((await files()).length,1);await shutdown();await configureArchive(root,agent,topicId,'off');
  assert.deepEqual(await files(),[]);await reopen();await send('再问');
  assert.doesNotMatch(JSON.stringify(requests[7].body),/archive_recall|ORIGINAL_73/);
  assert.ok(requests[7].body.messages.some(r=>r.content==='回查'));
});

test('wire usage drives recursive folding; a provider signature locks the chain and never enters archive',async t=>{
  const {configureArchive}=await import('../archive-grant.mjs');
  const {readFile,readdir}=await import('node:fs/promises');
  const {gunzipSync}=await import('node:zlib');
  for(const signed of [false,true]){
    const {root,send,requests,shutdown,reopen}=await setup(t,0,{
      usage:n=>({prompt_tokens:n<=3?21000:32500,prompt_cache_hit_tokens:20000,completion_tokens:80}),
      answer:n=>n>6?{role:'assistant',content:'完毕'}:{role:'assistant',content:'',tool_calls:[{id:'r'+n,type:'function',...(signed?{thought_signature:'PRIVATE_SIGNATURE'}:{}),function:n===1?{name:'vability',arguments:'{"action":"get","ref":"desktop-native"}'}:fcFunction('read_note',{name:'long.md'})}]},
    });
    await mkdir(join(root,'notes'));await writeFile(join(root,'notes','long.md'),'LARGE_'+'水'.repeat(7300));
    await shutdown();await configureArchive(root,agent,topicId,'on');await reopen();
    assert.equal((await send('查笔记')).at(-1).content,'完毕');
    assert.equal(requests.length,7);
    const msg=i=>requests[i].body.messages;
    assert.equal(msg(3).filter(x=>x.role==='tool').length,3);
    assert.equal(msg(6).at(-1).tool_call_id,'r6');
    if(signed){
      assert.equal(msg(6).filter(x=>x.role==='tool').length,6);
      assert.equal(msg(6).filter(x=>x.encrypted_content==='PRIVATE_SIGNATURE').length,6);
    }else{
      assert.equal(msg(4).filter(x=>x.role==='tool').length,2);
      assert.ok(msg(6).some(x=>x.content?.startsWith('[T2 sb:')));
      assert.equal(msg(6).filter(x=>x.role==='tool').length,2);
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
    async handle(req){if(req.url==='/v1/responses'&&++posts===3){paused.resolve();await release.promise;}},
    answer:n=>n>3?{role:'assistant',content:'好'}:{role:'assistant',content:'',tool_calls:[{id:'m'+n,type:'function',function:n===1?{name:'vability',arguments:'{"action":"get","ref":"desktop-native"}'}:fcFunction('read_note',{name:'long.md'})}]},
    usage:()=>({prompt_tokens:4000,prompt_cache_hit_tokens:3900,completion_tokens:20})
  });
  await mkdir(join(x.root,'notes'));await writeFile(join(x.root,'notes','long.md'),'SECRET_NOTE_'+'水'.repeat(4500));
  await x.shutdown();await configureArchive(x.root,agent,topicId,'on');await x.reopen();
  const pending=x.send('读两次');let view,live;
  try{
    await Promise.race([paused.promise,pending.then(()=>assert.fail('no third POST'))]);
    const stale=await x.watch();view=await x.watch();live=await view.state();
    assert.equal(live.hop,3);assert.equal(live.canRequest,true);assert.equal(live.folded,0);
    assert.equal(live.actual,null);assert.ok(live.estimate>4500);
    assert.doesNotMatch(JSON.stringify(live),/SECRET_NOTE|合成资料|model-key/);
    assert.equal((await stale.request(live.runId,3)).success,false);
    assert.equal((await view.request(live.runId,2)).success,false);
    assert.equal((await view.request(live.runId,3)).success,true);
    assert.equal((await view.request(live.runId,3)).success,false);
    assert.equal((await view.state()).manual,'queued');
  }finally{release.resolve();await pending;}
  const end=await view.state();assert.equal(end.active,false);assert.equal(end.actual,4000);
  assert.equal(end.manual,'applied');assert.equal(end.folded,1);assert.equal(end.t1,1);assert.equal(end.t2,0);
  assert.equal((await view.request(live.runId,4)).success,false);
  assert.equal(posts,4);assert.equal(x.requests[3].body.messages.filter(m=>m.role==='tool').length,2);
  assert.ok(x.requests[3].body.messages.some(m=>m.content?.startsWith('[T1 sb:')));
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
      async handle(req){if(req.url==='/v1/responses'&&++n===3){paused.resolve();await release.promise;}},
      answer:i=>i>(mode==='apply'?3:2)?{role:'assistant',content:'终稿'}:{role:'assistant',content:'',tool_calls:[{id:'u'+i,type:'function',function:i===1?{name:'vability',arguments:'{"action":"get","ref":"desktop-native"}'}:fcFunction('read_note',{name:'note.md'})}]},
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
      await Promise.race([paused.promise,send.then(()=>assert.fail('no third request'))]);
      client.watch();button.click();
      await t.waitFor(()=>assert.equal(panel.getSnapshot().pressure?.hop,3),{timeout:4000});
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
      assert.equal(x.requests.length,mode==='apply'?4:3);
      if(mode==='apply')assert.ok(x.requests.at(-1).body.messages.some(m=>m.content?.startsWith('[T1 sb:')));
      scope={...scope,topicId:'elsewhere'};panel.refresh();assert.equal(button.dataset.pressureSource,'fold_idle');
      assert.equal(await old.request(),false);assert.deepEqual(commands,mode==='off'?[]:['fold-compact']);assert.deepEqual(errors,[]);
    }finally{release.resolve();await send;client.dispose();panel.dispose();core.stop();dom.window.close();}
  }
});

test('desktop continues beyond 9 hops and 16 calls including a wide batch; cards survive reopen',async t=>{
  const x=await setup(t,0,{answer(n){
    if(n===1)return {role:'assistant',content:'',tool_calls:[{id:'v_load_dn',type:'function',function:{name:'vability',arguments:'{"action":"get","ref":"desktop-native"}'}}]};
    return n>12?{role:'assistant',content:'长链完成'}:{role:'assistant',content:'',tool_calls:Array.from({length:n===2?17:1},(_,i)=>({id:`calc_${n}_${i}`,type:'function',function:{name:'calculator',arguments:'{"op":"multiply","a":3,"b":7}'}}))};
  }});
  assert.equal((await x.send('多次计算')).at(-1).content,'长链完成');
  assert.equal(x.requests.length,13);assert.equal(x.lookups.length,1);
  assert.equal(x.requests.at(-1).body.messages.filter(m=>m.role==='tool').length,28);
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

for (const mode of ['recover','busy','decline','incomplete','query-error']) test('desktop Forge followup: '+mode,async t=>{
  const {profileLinkFile,sign}=await import('../native/forge-contract.mjs');
  const key='c'.repeat(64), wire=[], calls=[];
  const x=await setup(t,0,{
    async bind({root,origin}){await writeFile(profileLinkFile(root),JSON.stringify({version:2,mode:'profile',port:Number(new URL(origin).port),key}));},
    wire:body=>wire.push(body),
    handle(req,res,body){
      if(req.url==='/call'){
        calls.push(body.packet.name);
        const failed=mode==='query-error'||mode==='incomplete';
        const raw=JSON.stringify(failed?{state:'failed',text:'query rejected'}:{state:'returned',text:'workspace ready'});
        res.setHeader('x-forge',sign(key,body.nonce+':'+raw));res.end(raw);return true;
      }
      if(req.url!=='/v1/responses'||wire.length===1)return false;
      if(mode==='incomplete'){
        res.end(JSON.stringify({status:'incomplete',output:[]}));return true;
      }
      if(mode==='query-error'||(mode==='recover'&&wire.length===3))return false;
      res.writeHead(503,{'retry-after':'0','x-should-retry':mode==='decline'?'false':'true'});res.end('private upstream detail');return true;
    },
    answer(n){return n===1?{role:'assistant',content:'先查询。',tool_calls:[
      ...forgeAnswer(1).tool_calls,
      {id:'query1',type:'function',function:fcFunction('project_forge',{command:'Query',projectId:'p',code:'return 1'})},
    ]}:{role:'assistant',content:'已续答'};},
  });
  const row=(await x.send('查工程')).at(-1);
  assert.deepEqual(calls,['forge_query']);
  assert.equal(wire.length,mode==='recover'||mode==='busy'?3:2);
  if(wire.length===3)assert.deepEqual(wire[2],wire[1]);
  const receipts=wire[1].input.filter(i=>i.type==='function_call_output');
  assert.deepEqual(receipts.map(i=>i.call_id),['v1','query1']);
  if(mode==='query-error'||mode==='incomplete')assert.equal(receipts[1].output,'query rejected');
  if(mode==='recover'||mode==='query-error')assert.equal(row.content,'已续答');
  else {
    assert.equal(row.finishReason,'failed');
    assert.match(row.content,mode==='incomplete'?/回复不完整/:/HTTP 503/);
    assert.doesNotMatch(row.content,/private upstream detail/);
    await x.reopen();
    const saved=await x.window().host.inspectRows({itemId:agent,topicId});
    assert.deepEqual(saved.at(-1),row);
    await x.send('继续');
    const next=wire.at(-1).input;
    assert.match(JSON.stringify(next),/查工程.*回复未完成/s);
    assert.doesNotMatch(JSON.stringify(next),/query rejected|先查询|workspace ready|private upstream detail|function_call|HTTP 503/);
    assert.deepEqual(calls,['forge_query']);
  }
});

for(const chat of [false,true]) test('desktop failed question survives followup and reopen without disclosing failure: chat='+chat,async t=>{
  let fail=false, lastChat;
  const f=await setup(t,1,{
    handle(req,res,body){
      if(req.url==='/v1/threadfold/context')return false;
      if(!fail && req.url==='/v1/chat/completions') {
        lastChat=body.messages;
        res.end(JSON.stringify({id:'chatcmpl-ok',model,choices:[{index:0,message:{role:'assistant',content:'成功答复'},finish_reason:'stop'}]}));return true;
      }
      if(!fail)return false;
      res.writeHead(503,{'x-should-retry':'false'});res.end('secret-failure');return true;
    },answer:()=>({role:'assistant',content:'成功答复'}),
  });
  if(chat)await f.chatModels([model]);
  await f.send('之前的提问');fail=true;
  await f.send('日记界面需求');fail=false;
  for (const prompt of ['继续','再问']) {
    await f.send(prompt);
    const messages=chat?lastChat:f.requests.at(-1).body.messages;
    const history=messages.slice(1,-1);
    assert.deepEqual(history.slice(0,3).map(m=>[m.role,m.content]),[['user','之前的提问'],['assistant','成功答复'],['user','日记界面需求']]);
    assert.equal(history[3].role,'assistant');assert.match(history[3].content,/回复未完成/);
    assert.equal(history.filter(m=>m.content==='日记界面需求').length,1);
    assert.doesNotMatch(JSON.stringify(messages),/secret-failure|HTTP 503/);
    assert.doesNotMatch(JSON.stringify(f.lookups.at(-1).body),/日记界面需求|回复未完成/);
    await f.reopen();
  }
  const {host}=f.window(),scope={itemId:agent,topicId};
  const rows=await host.readRows(scope);
  const i=rows.findIndex(r=>r.content==='日记界面需求');
  assert.ok(i>0);
  assert.equal(rows[i+1].finishReason,'failed');
  await host.replaceRows(rows,rows.filter((r,j)=>j!==i && (chat || j!==i+1)),scope);
  if(chat){
    const ack=await host.route(f.window().event,'submit',{topic:{ownerType:'agent',ownerId:agent,topicId},trigger:'reply',immediate:true,removeFrom:rows[i+1].id},()=>assert.fail('legacy'));
    assert.equal(ack.code,'QUESTION_REMOVED');
  }
  await f.reopen();await f.send('删除之后');
  assert.doesNotMatch(JSON.stringify(chat?lastChat:f.requests.at(-1).body.messages),/日记界面需求|回复未完成/);
});

for(const legacy of [false,true]) test('desktop failed regeneration restores tail on failure and replaces on success; legacy='+legacy,async t=>{
  const {readFile,readdir}=await import('node:fs/promises');
  let down=true;const wire=[];
  const f=await setup(t,0,{
    handle(req,res,body){
      if(req.url!=='/v1/responses')return false;
      wire.push(body.messages);
      if(!down)return false;
      res.writeHead(503,{'x-should-retry':'false'});res.end('private-error');return true;
    },answer:()=>({role:'assistant',content:'成功替换'}),
  });
  const scope={itemId:agent,topicId},topic={ownerType:'agent',ownerId:agent,topicId};
  await f.send('前一个问题');
  const failed=(await f.send('目标提问')).at(-1);assert.equal(failed.finishReason,'failed');
  down=false;await f.send('之后的提问');await f.shutdown();
  const name=(await readdir(f.root,{recursive:true})).find(n=>n.endsWith('history.json') && n.includes('topic-'));
  const path=join(f.root,name),disk=async()=>JSON.parse(await readFile(path,'utf8'));
  const doc=await disk();assert.ok(doc.replay.runs.includes(failed.id));
  if(legacy){
    doc.replay.runs=[];
    Object.assign(doc.turns[1],{partial:'旧半答',toolFailure:'INCOMPLETE',cards:[{id:'v1',name:'vability',key:'list',state:'ok'}]});
    await writeFile(path,JSON.stringify(doc));
  }
  await f.reopen();const before=await f.window().host.readRows(scope);
  async function retry(){
    const {host,event}=f.window();const n=wire.length;
    const ack=await host.route(event,'submit',{topic,trigger:'reply',immediate:true,removeFrom:failed.id},()=>assert.fail('legacy route'));
    assert.equal(ack.success,true,JSON.stringify(ack));
    const end=Date.now()+5000;
    while(host.active && Date.now()<end)await new Promise(r=>setTimeout(r,10));
    assert.ok(!host.active);assert.equal(wire.length,n+1);
    const body=JSON.stringify(wire.at(-1));
    assert.equal(body.match(/目标提问/g)?.length,1);
    assert.doesNotMatch(body,/之后的提问|旧半答|private-error|function_call/);
    assert.equal(body.includes('前一个问题'),!legacy);
    await f.reopen();return f.window().host.readRows(scope);
  }
  down=true;assert.deepEqual(await retry(),before);
  assert.deepEqual((await disk()).replay.runs,doc.replay.runs);
  down=false;const after=await retry();assert.equal(after.length,4);
  assert.equal(after.at(-1).finishReason,'completed');assert.equal(after.at(-1).content,'成功替换');
  const saved=await disk(),last=saved.turns.at(-1);
  assert.notEqual(last.runId,failed.id);assert.ok(saved.replay.runs.includes(last.runId));
  assert.ok(!last.partial&&!last.cards&&!last.toolFailure);
  await f.send('新的追问');assert.doesNotMatch(JSON.stringify(wire.at(-1)),/之后的提问|旧半答/);
});

test('desktop regenerate: stop before headers keeps tail, stop mid-stream commits partial and a crash can recover it',async t=>{
  const {readFile,readdir,copyFile,access}=await import('node:fs/promises');
  const {dirname}=await import('node:path');
  const {openHistory}=await import('../runtime/history.mjs');
  const wait=async probe=>{
    for(let i=0;i<300;i++){const value=await probe();if(value)return value;await new Promise(r=>setTimeout(r,20));}
    assert.fail('timed out');
  };
  let phase='reject',held,last;
  const f=await setup(t,0,{stream:true,handle(req,res,body){
    if(req.url!=='/v1/chat/completions')return false;
    last=body.messages;
    if(phase==='reject'){res.writeHead(429).end('private');return true;}
    if(phase==='headers'){held=res;return true;}
    res.writeHead(200,{'content-type':'text/event-stream'});
    const delta={role:'assistant',content:phase==='partial'?'半句进度':'普通回答'};
    res.write('data: '+JSON.stringify({id:'chatcmpl-1',model,choices:[{index:0,delta,finish_reason:phase==='partial'?null:'stop'}]})+'\n\n');
    if(phase==='partial')held=res;else res.end('data: [DONE]\n\n');
    return true;
  }});
  await f.chatModels([model]);
  const target=(await f.send('目标原问题')).at(-1);assert.equal(target.finishReason,'failed');
  phase='ok';const before=await f.send('原来的后续');
  const topic={ownerType:'agent',ownerId:agent,topicId},scope={itemId:agent,topicId};
  const {host,event}=f.window();
  const route=(name,args)=>host.route(event,name,{topic,...args},()=>assert.fail('legacy'));
  const retry=async mode=>{
    held=null;phase=mode;
    assert.ok((await route('submit',{trigger:'reply',immediate:true,removeFrom:target.id})).success);
    await wait(()=>held);return host.activity()[0].id;
  };
  const stop=async reply=>{
    const r=await route('stop',{reply,retractWithinMs:30000});held.end();assert.ok(r.success);assert.equal(r.retracted,false);
    await wait(()=>!host.active);
  };
  const first=await retry('headers');await stop(first);
  assert.deepEqual(await host.readRows(scope),before);
  const id=await retry('partial');assert.notEqual(id,first);
  assert.ok((await route('stop',{reply:first,retractWithinMs:0})).stale);
  const file=join(f.root,(await readdir(f.root,{recursive:true})).find(n=>n.endsWith('history.json')&&n.includes('topic-')));
  const draft=join(dirname(file),'reply.recovery.json');
  await wait(()=>readFile(draft,'utf8').then(text=>text.includes('半句进度'),()=>false));
  const clone=join(f.root,'crash-copy');await mkdir(clone);
  for(const name of ['history.json','reply.recovery.json'])await copyFile(join(dirname(file),name),join(clone,name));
  await stop(id);
  const rows=await host.readRows(scope);assert.equal(rows.length,2);assert.equal(rows[1].id,id);
  assert.equal(rows[1].finishReason,'cancelled');assert.equal(rows[1].content,'半句进度');
  await assert.rejects(access(draft),{code:'ENOENT'});
  const recovered=(await openHistory(clone)).read().turns;
  assert.equal(recovered.length,1);assert.equal(recovered[0].partial,'半句进度');assert.equal(recovered[0].runId,id);
  await assert.rejects(access(join(clone,'reply.recovery.json')),{code:'ENOENT'});
  assert.doesNotMatch(JSON.stringify(last),/原来的后续/);
  assert.ok(JSON.parse(await readFile(join(clone,'history.json'),'utf8')).replay.runs.includes(id));
  phase='ok';
  for(const prompt of ['继续','冷开追问']){
    await f.send(prompt);
    assert.equal(last[1].content,'目标原问题');assert.match(last[2].content,/半句进度.*已中止/s);
    assert.doesNotMatch(JSON.stringify(last),/原来的后续|private/);await f.reopen();
  }
  const current=f.window().host,all=await current.readRows(scope);
  await current.replaceRows(all,all.filter(r=>r.id!==id),scope);
  await f.reopen();await f.send('单删答复后');assert.doesNotMatch(JSON.stringify(last),/半句进度|已中止/);
});

for(const marked of [false,true])test('desktop stop after tool: prose once, only explicit Ink, cold-open and forget; ink='+marked,async t=>{
  const waiting=Promise.withResolvers();let hops=0;
  const f=await setup(t,1,{
    handle(req,res){
      if(req.url!=='/v1/responses'||++hops!==2)return false;
      res.writeHead(200);res.flushHeaders();waiting.resolve(res);return true;
    },
    answer(n){return n===1?{role:'assistant',content:'工具前的公开进度。',tool_calls:[{id:'ink1',type:'function',function:{name:'vability',arguments:JSON.stringify({action:'get',ref:'desktop-native',...(marked?{ink:'mark_history'}:{})})}}]}:{role:'assistant',content:'收到'};},
  });
  const scope={itemId:agent,topicId},topic={ownerType:'agent',ownerId:agent,topicId};
  const run=f.send('工具停止测试'),res=await waiting.promise;
  const {host,event}=f.window();
  const r=await host.route(event,'stop',{topic,reply:host.activity()[0].id,retractWithinMs:0},()=>assert.fail('legacy'));
  res.end();assert.ok(r.success);const row=(await run).at(-1);assert.equal(row.finishReason,'cancelled');
  assert.equal(row.assistantSegments[0].content,'工具前的公开进度。');
  for(const prompt of ['为什么这样做','重开继续']){
    await f.send(prompt);const wire=JSON.stringify(f.requests.at(-1).raw.input);
    assert.equal(wire.match(/工具前的公开进度/g)?.length,1);assert.match(wire,/工具停止测试.*已中止/s);
    assert.equal(wire.includes('四则运算'),marked);assert.doesNotMatch(wire,/function_call|ink1/);
    assert.doesNotMatch(JSON.stringify(f.lookups.at(-1).body),/工具前的公开进度/);
    await f.reopen();
  }
  const current=f.window().host,all=await current.readRows(scope);
  await current.replaceRows(all,all.slice(2),scope);
  await f.reopen();await f.send('删后继续');assert.doesNotMatch(JSON.stringify(f.requests.at(-1).raw.input),/工具停止测试|工具前的公开进度|四则运算|已中止/);
});

test('failed tool diagnostics survive edits without becoming prose and leave with their answer',async()=>{
  const {planEdit}=await import('../native/edits.mjs');
  const {toRows}=await import('../native/project-view.mjs');
  const {parseHistory}=await import('../runtime/history.mjs');
  const topic={ownerId:agent,topicId},identity=t=>({id:t.requestId,name:'user',timestamp:1});
  const turn={requestId:randomUUID(),runId:randomUUID(),user:'old',status:'failed',partial:'开头',toolFailure:'INCOMPLETE',
    cards:[{id:'v1',name:'vability',key:'list',state:'ok'}]};
  const parse=turns=>parseHistory(JSON.stringify({version:2,revision:2,turns}));
  assert.throws(()=>parse([{...turn,toolFailure:'private text'}]),/INVALID_HISTORY/);
  const rows=toRows([turn],identity,topic),next=[{...rows[0],content:'new'},rows[1]];
  const edited=planEdit([turn],identity,rows,next,topic);
  assert.equal(parse(edited).turns[0].partial,'开头');
  const removed=planEdit(edited,identity,next,next.slice(0,1),topic);
  assert.equal(parse(removed).turns[0].status,'unanswered');
  assert.ok(!Object.hasOwn(removed[0],'toolFailure'));
});

test('desktop Pi: missing argument, failed lookup and recovery share one turn after model switch',async t=>{
  async function run(on,observeTavern,manual=true){
  const {profileLinkFile,sign}=await import('../native/forge-contract.mjs');
  const key='a'.repeat(64),calls=[];
  const x=await setup(t,0,{tavernGuidance:on,observeTavern,
    async bind({root,origin}){await writeFile(profileLinkFile(root),JSON.stringify({version:2,mode:'profile',port:Number(new URL(origin).port),key}));},
    answer(n){
      if(n===1){const r=forgeAnswer(1);if(!manual)r.tool_calls[0].function.arguments=JSON.stringify({action:'list'});return r;}
      const step=[['GetProject',{}],['GetProject',{projectId:'gone'}],['ListProjects',{}]][n-2];
      return step?{role:'assistant',content:n===2?'即使参数错误也保留正文。':'',tool_calls:[{id:'try'+n,type:'function',function:fcFunction('project_forge',{command:step[0],...step[1]})}]}:{role:'assistant',content:'工程列表为空'};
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
  assert.deepEqual(calls,['forge_get_project','forge_get_project','forge_list_projects']);
  assert.equal(x.requests.length,5);assert.ok(x.requests.every(r=>r.body.model==='alternate/chat'));
  const results=x.requests.at(-1).body.messages.filter(m=>m.role==='tool');
  assert.deepEqual(results.map(m=>m.tool_call_id),['v1','try2','try3','try4']);
  assert.match(results[1].content,/missing project|projectId/);assert.match(results[2].content,/forge_list_projects/);
  await x.reopen();const saved=await x.window().host.inspectRows({itemId:agent,topicId});
  assert.deepEqual(saved.at(-1).assistantSegments.flatMap(s=>s.tool_calls??[]).map(c=>c.foldStatus),['ok','failed','failed','ok']);
  assert.equal(saved.at(-1).assistantSegments.filter(s=>s.content==='即使参数错误也保留正文。').length,1);
    const marker='[VAbility · ability:project/failed · 本次参考]';
    const projected=x.requests.map(r=>r.body.messages.some(m=>['system','developer'].includes(m.role) && m.content?.includes?.(marker)));
    // Both GetProject calls now reach the host and fail. Guide after try2; deduplicate try3.
    assert.deepEqual(projected,[false,false,on&&!manual,false,false]);
    assert.ok(!JSON.stringify(saved).includes(marker));
    return x.requests.map(r=>r.body);
  }
  const events=[];
  if(process.env.FOLD_TAVERN_GUIDANCE!=='1')await run(false);
  await run(true);
  const baseline=await run(true,undefined,false);
  const traced=await run(true,e=>events.push(e),false);
  assert.ok(events.length>0);
  assert.deepEqual(traced,baseline);
});

test('profile Forge link: vability describes an authorized fc target and preserves command cards across reopen',async t=>{
  const {profileLinkFile,sign}=await import('../native/forge-contract.mjs');
  const key='f'.repeat(64),calls=[];
  const prose='先说一句再查工作区。\n'+ '0 < n && n > 1 🐋'.repeat(90)+'正文末尾';
  const edit={projectId:'p',reason:'test',files:[{path:'a.js',edits:[{target:'erase',replace:''},{op:'insert',after:0,content:'// line\n'}]}]};
  const query={projectId:'p',commit:false,code:'const p="threadfold-v2/";\n'+'/*完整*/'.repeat(160)+'\nreturn q.files(p+"**");',reason:'UI 入口'};
  const bash={projectId:'p',script:'echo first\necho last',observe:'',query:' ',probe:'',experiment:''};
  const {send,requests,root,reopen,window}=await setup(t,0,{
    async bind({root:r,origin}){
      await writeFile(profileLinkFile(r),JSON.stringify({version:2,mode:'profile',port:Number(new URL(origin).port),key}));
    },
    answer(n){
      if(n===1)return forgeAnswer(1);
      if(n===2)return {role:'assistant',content:prose,tool_calls:[
        {id:'ws1',index:1,type:'function',function:fcFunction('project_forge',{command:'ListWorkspaces'})},
        {id:'q3',index:2,type:'function',function:fcFunction('project_forge',{command:'Query',...query})},
        {id:'b4',index:3,type:'function',function:fcFunction('project_forge',{command:'Bash',...bash})},
        {id:'ps2',index:4,type:'function',function:fcFunction('project_forge',{command:'ListProjects',workspace:'',workspaceAlias:'',query:'',status:'',search:'',limit:20})},
        {id:'ed5',index:5,type:'function',function:fcFunction('project_forge',{command:'EditCode',...edit})},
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
  assert.deepEqual(requests.at(-1).body.messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['v1','ws1','q3','b4','ps2','ed5']);
  await reopen();
  const saved=await window().host.inspectRows({itemId:agent,topicId});
  assert.deepEqual(saved.at(-1).assistantSegments.flatMap(s=>s.tool_calls??[]).map(c=>c.function.name),['vability','forge_list_workspaces','forge_query','forge_bash','forge_list_projects','forge_edit_code']);
  for(const view of [rows,saved]) {
    const all=view.at(-1).assistantSegments.flatMap(s=>s.tool_calls??[]);
    for(const [id,expected] of [['q3',query],['b4',bash]]) {
      const c=all.find(x=>x.id===id);
      assert.equal(c.foldReceipt,null);
      assert.deepEqual(JSON.parse(c.function.arguments),expected);
    }
  }
  assert.deepEqual(calls.find(c=>c.name==='forge_bash').args,{projectId:'p',script:bash.script});
  const firstTools=requests[0].body.tools.map(x=>x.function.name);
  assert.deepEqual(firstTools,['vability','fc']);
  const loadReceipt=JSON.parse(requests[1].body.messages.find(m=>m.role==='tool'&&m.tool_call_id==='v1').content);
  assert.deepEqual(loadReceipt.tools,['project_forge']);assert.ok(!('loaded' in loadReceipt));
  assert.match(loadReceipt.manual,/project_forge/);
  assert.match(loadReceipt.manual,/q\.stageEdit/);
  assert.match(loadReceipt.manual,/cap_d_\*/);
  assert.match(loadReceipt.manual,/FAKE_GREEN/);
  const secondTools=requests[1].body.tools.map(x=>x.function);
  assert.deepEqual(requests[1].body.tools, requests[0].body.tools);
  const wire=secondTools.find(t=>t.name==='fc');
  assert.equal(wire.parameters.additionalProperties,true);
  assert.deepEqual(wire.parameters.required,['tool']);
  assert.ok(Buffer.byteLength(JSON.stringify(wire))<1024);
  assert.deepEqual(calls.map(c=>[c.name,c.agent]),[['forge_list_workspaces',agent],['forge_query',agent],['forge_bash',agent],['forge_list_projects',agent],['forge_edit_code',agent]]);
  assert.deepEqual(calls[1].args,query);
  assert.deepEqual(calls[4].args,edit);
  const replay=requests[2].body.messages.flatMap(m=>m.tool_calls??[]).find(c=>c.id==='ed5');
  assert.equal(replay.function.name,'fc');
  assert.deepEqual(JSON.parse(replay.function.arguments),{tool:'project_forge',command:'EditCode',...edit});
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
  assert.ok(previous.content.endsWith(prose+'工作区已查'));
  assert.equal(previous.content.split(prose).length,2);
  assert.ok(!history.some(m=>m.role==='tool'||m.tool_calls||JSON.stringify(m).includes('ListWorkspaces returned')));
});

test('diary: three granted FCs survive guide reads, share cursors and disappear on revocation',async t=>{
  const required=(...keys)=>keys.map(k=>[k,'string',true,k+' hint']);
  const fields={diary_create:required('maid','Date','Content'),diary_update:required('folder','target','replace'),
    diary_recall:required('query','folder'),diary_archive:required('urls')};
  const update={folder:'作者',target:'private-diary-body',replace:'new private-diary-body'};
  const recall={folder:'作者',query:'private-recall-query'};
  let granted=true;
  const calls=[],auth=[];
  const entry={maid:'作者',Date:'2026-12-24',Content:'private-diary-body'};
  const f=await setup(t,0,{
    handle(req,res,b){
      if(!req.url.startsWith('/v1/threadfold/context'))return false;
      auth.push(req.headers.authorization);
      if(req.url.endsWith('/diary')){
        calls.push(b);
        res.end(JSON.stringify(b.name==='diary_archive'?{status:'partial',text:'one path failed'}:{status:'success',text:b.name==='diary_create'?'长🐋'.repeat(11000)+'last-page':'confirmed'}));
      }else res.end(JSON.stringify({version:1,system:'角色',optional:'',...(granted && req.headers['x-threadfold-diary']==='1'?{diary:fields}:{})}));
      return true;
    },
    answer(n,b){
      const cursor=/cursor=([a-f0-9-]+)/.exec(b.messages.at(-3)?.content)?.[1];
      const step=[null,['diary_create',entry],['vability',{action:'get',ref:'diary'}],['diary',{command:'more',cursor}],
        ['diary',{command:'archive',urls:'作者/a.txt'}],['vability',{action:'list'}],['diary_update',update],['diary_recall',recall]][n];
      return step?{role:'assistant',content:'',tool_calls:[{id:'diary'+n,type:'function',function:step[0]==='diary'?fcFunction(...step):{name:step[0],arguments:JSON.stringify(step[1])}}]}:{role:'assistant',content:'完成'};
    }
  });
  const rows=await f.send('测试日记');
  const wire=f.requests.map(x=>x.body);
  assert.equal(wire.length,8);
  const base=['diary_create','diary_recall','diary_update','fc','vability'];
  for(const [i,{tools}] of wire.entries()) {
    assert.deepEqual(tools.map(t=>t.function.name).sort(),base);
    for(const {function:fn} of tools) {
      if(!fields[fn.name]) { assert.ok(['fc','vability'].includes(fn.name));continue; }
      assert.ok(fn.description);
      assert.deepEqual(fn.parameters.required,fields[fn.name].map(([k])=>k));
      for(const [k,,,hint] of fields[fn.name]) assert.equal(fn.parameters.properties[k].description,hint);
    }
  }
  assert.match(wire[1].messages.at(-1).content,/fc.*diary.*more/);
  const manual=JSON.parse(wire[2].messages.at(-1).content).manual;
  assert.match(manual,/archive\(urls:string\)/);
  assert.match(manual,/more\(cursor:string\)/);
  assert.doesNotMatch(manual,/LightMemoAssoc|assoc_recall|tagmemo_ab|discover|(?:create|update|recall)\(/);
  assert.match(manual,/"enum":\["archive","more"\]/);
  assert.match(wire[3].messages.at(-1).content,/last-page/);
  assert.match(wire[4].messages.at(-1).content,/partial.*one path failed/s);
  assert.deepEqual(calls,[{version:1,name:'diary_create',args:entry},{version:1,name:'diary_archive',args:{urls:'作者/a.txt'}},
    {version:1,name:'diary_update',args:update},{version:1,name:'diary_recall',args:recall}]);
  assert.equal(new Set(auth).size,1);assert.equal(auth.length,5);
  assert.ok(!JSON.stringify(wire).includes(auth[0].slice(7)));
  // UI cards carry the write/update input so native diary cards render after reopen;
  // receipts (including paginated tails like last-page) never land in cards or rows.
  assert.match(JSON.stringify(rows),/private-diary-body/);
  assert.doesNotMatch(JSON.stringify(rows),/last-page/);
  const writeCalls = rows.flatMap(r => r.assistantSegments ?? []).flatMap(s => s.tool_calls ?? []).filter(c => ['diary_create','diary_update'].includes(c.function.name));
  assert.equal(writeCalls.length, 2);
  assert.equal(JSON.parse(writeCalls[0].function.arguments).Content, entry.Content);
  assert.equal(JSON.parse(writeCalls[1].function.arguments).replace, update.replace);
  // Also persist receipt metadata shape when the receipt is a real DailyNote envelope.
  granted=false;
  const beforeReopen=JSON.stringify(await f.window().host.inspectRows({itemId:agent,topicId}));
  await f.reopen();
  const coldRows=await f.window().host.inspectRows({itemId:agent,topicId});
  assert.equal(JSON.stringify(coldRows),beforeReopen,'cold reopen keeps diary display cards identical');
  await f.send('第二轮');
  assert.deepEqual(f.requests.at(-1).body.tools.map(x=>x.function.name),['vability','fc']);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).body.messages),/private-diary-body|private-recall-query|last-page/);
});

test('diary cards: whitelist args, receipt filename/folder meta, replayProse and model-wire isolation', async () => {
  const {beginCard,endCard,validCards,cardArguments,replayProse}=await import('../runtime/tool-cards.mjs');
  const {answer}=await import('../native/project-view.mjs');
  // Direct diary_create on desktop: store whitelisted display args, strip ink.
  const run={id:'r1',text:''};
  beginCard(run,{id:'dc1',name:'diary_create',desktop:true,arguments:{maid:'溟月',folder:'溟月',Date:'2027-01-01',fileName:'后缀',Content:'新年正文\nTag: 测试',Tag:'测试',preserveFileUrls:true,ink:'mark_history'}});
  endCard(run,'dc1','ok','diary_create success\n'+JSON.stringify({message:'已保存',folder:'溟月',fileName:'2027-01-01-01_20_00-后缀.txt',indexStatus:'queued'}));
  assert.equal(validCards(run.cards),true);
  assert.equal(cardArguments(run.cards[0]).Content,'新年正文\nTag: 测试');
  assert.equal('ink' in JSON.parse(run.cards[0].args),false);
  assert.deepEqual(run.cards[0].diary,{fileName:'2027-01-01-01_20_00-后缀.txt',folder:'溟月'});
  assert.doesNotMatch(JSON.stringify(run.cards),/indexStatus|message/);

  // Legacy diary entry with command update maps to diary_update.
  const run2={id:'r2',text:''};
  beginCard(run2,{id:'du1',name:'diary',desktop:true,arguments:{command:'update',folder:'日常',target:'旧段落',replace:'新段落'}});
  endCard(run2,'du1','ok','diary_update success\n{"folder":"日常","fileName":"2027-01-01.txt"}');
  assert.equal(run2.cards[0].name,'diary_update');
  assert.equal(validCards(run2.cards),true);
  assert.deepEqual(JSON.parse(run2.cards[0].args),{folder:'日常',target:'旧段落',replace:'新段落'});

  // Non-desktop or pi calls do not persist diary bodies into cards.
  const nonDesktop={id:'r3',text:''};
  beginCard(nonDesktop,{id:'nd1',name:'diary_create',desktop:false,arguments:{maid:'m',Date:'2027-01-01',Content:'secret-body'}});
  endCard(nonDesktop,'nd1','ok','diary_create success\n{"fileName":"a.txt"}');
  assert.equal(nonDesktop.cards[0].args,undefined);
  assert.equal(cardArguments(nonDesktop.cards[0]).Content,undefined);
  assert.equal(validCards(nonDesktop.cards),true);

  // Failed writes do not attach receipt meta; replayProse strips cards for cross-turn model replay.
  const failedRun={id:'r4',text:''};
  beginCard(failedRun,{id:'f1',name:'diary_update',desktop:true,arguments:{target:'x',replace:'y'}});
  endCard(failedRun,'f1','failed','diary_update error\nTarget content not found');
  assert.equal(failedRun.cards[0].diary,undefined);
  assert.equal(validCards(failedRun.cards),true);
  const replayed=replayProse({status:'completed',user:'写吧',assistant:'写好了',cards:run.cards});
  assert.equal(replayed.cards,undefined);
  assert.doesNotMatch(JSON.stringify(replayed),/新年正文/);

  // Malformed or tampered persisted args are rejected by validCards.
  assert.equal(validCards([{...run.cards[0],args:'{"unknown":1}'}]),false);
  assert.equal(validCards([{...run.cards[0],args:'{"Content":123}'}]),false);
  assert.equal(validCards([{...run.cards[0],diary:{fileName:'bad\nname'}}]),false);

  // Real VCPToolBox normalizeToolResultEnvelope emits pretty multi-line JSON from result object.
  const prettyRun={id:'r5',text:''};
  beginCard(prettyRun,{id:'p1',name:'diary_create',desktop:true,arguments:{maid:'溟月',folder:'日常',Date:'2027-01-01',Content:'真实多行正文'}});
  endCard(prettyRun,'p1','ok','diary_create success\n'+JSON.stringify({message:'已保存',folder:'日常',fileName:'2027-01-01-02_05_00-元旦.txt',indexStatus:'queued'},null,2));
  assert.equal(validCards(prettyRun.cards),true);
  assert.deepEqual(prettyRun.cards[0].diary,{folder:'日常',fileName:'2027-01-01-02_05_00-元旦.txt'});
  const {toRows}=await import('../native/project-view.mjs');
  const viewRow=toRows([{runId:'rundiaryview1',requestId:'reqdiaryview1',user:'写',status:'completed',assistant:'好了',cards:prettyRun.cards}],t=>({id:`${t.runId}-a`,timestamp:1798800000000}),{topicId:'t',ownerId:'a'},true).find(r=>r.role==='assistant');
  const dCall=viewRow.assistantSegments.flatMap(s=>s.tool_calls??[])[0];
  assert.equal(dCall.foldDiary.fileName,'2027-01-01-02_05_00-元旦.txt');
  assert.match(dCall.function.arguments,/真实多行正文/);
});

test('desktop packs: descriptions live in manuals; preserve user fields and non-desktop schemas',async()=>{
  const {bindAbilities}=await import('../runtime/run-tools.mjs');
  const parameters={type:'object',properties:{description:{type:'array',items:{type:'string',description:'item hint'}}}};
  const packs=[{id:'example',version:'1',manual:'guide',readers:[{name:'example',description:'example hint',parameters,read:async()=>''}]}];
  const p=bindAbilities(packs,{desktop:true}).get('example');
  assert.match(p.manual,/example.description: item hint/);
  assert.equal(p.tools[0].description,'');
  assert.deepEqual(p.tools[0].parameters.properties.description.items,{type:'string'});
  assert.equal(parameters.properties.description.items.description,'item hint');
  assert.equal(bindAbilities(packs,{}).get('example').tools[0].description,'example hint');
});

test('diary: legacy catalog is narrowed; bad commands, nested params and reused cursors fail locally',async()=>{
  const {diaryPack}=await import('../native/diary.mjs');
  const fields=[['query','string',true,'query']];
  const pack=diaryPack({diary_recall:fields,diary_assoc_recall:fields,diary_tagmemo_ab:fields,diary_discover:fields},'invalid','not-a-real-token');
  assert.deepEqual(pack.readers.map(r=>r.name),['diary','diary_recall']);
  await assert.rejects(pack.readers[0].read({command:'recall',query:'fixture'}),/未知日记命令/);
  assert.doesNotMatch(pack.manual,/assoc_recall|tagmemo_ab|discover/);
  for(const command of ['assoc_recall','tagmemo_ab','discover','__proto__']) await assert.rejects(pack.readers[0].read({command,query:'fixture'}),/未知日记命令/);
  await assert.rejects(pack.readers[1].read({params:{query:'fixture'}}),/query/);
  await assert.rejects(pack.readers[0].read({command:'more',cursor:'old'}),/已过期/);
});

test('failed attachment rows explain recoverable failures without echoing unknown reasons', async () => {
  const {toRows}=await import('../native/project-view.mjs');
  const message=failure=>toRows([{runId:'demo',user:'test',status:'failed',files:[{}],failure}],
    ()=>({id:'u',name:'user',timestamp:1}),{ownerId:'test',topicId:'demo'},true).at(-1).content;
  assert.match(message('HTTP_413'),/413.*分批/);
  assert.match(message('CONTEXT_LIMIT'),/上下文/);
  assert.match(message('TIMEOUT'),/超时/);
  assert.doesNotMatch(message('untrusted detail'),/untrusted/);
});
