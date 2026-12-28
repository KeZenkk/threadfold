import test from 'node:test';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {modelAccess,digest} from '../native/model-access.mjs';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {createResponder} from '../runtime/agent.mjs';
import {createModelProfile} from '../runtime/model-profile.mjs';
import {requestPolicy} from '../runtime/request-adapter.mjs';
import {sampleReader} from '../native/sample-reader.mjs';
import {listenFixture,input,frame,done} from './fixtures/topic-loop.mjs';

const check=(name,fn)=>test('S12-C '+name,{timeout:10000},fn);
const usage={prompt_tokens:70,completion_tokens:4,prompt_tokens_details:{cached_tokens:20}};
const result=(content='answer',calls)=>({choices:[{index:0,finish_reason:calls?'tool_calls':'stop',
  message:{role:'assistant',content,...(calls?{tool_calls:calls}:{})}}],usage});
const tool={id:'pc1',type:'function',function:{name:'fold_sample',arguments:'{"key":"blue"}'}};
function json(r,body=result()){r.writeHead(200,{'content-type':'application/json; charset=utf-8'});r.end(JSON.stringify(body));}
function sse(r){r.writeHead(200,{'content-type':'text/event-stream'});}
async function harness(t,reply,policy={},stream=false,grantControl=policy.interrupt===true){
  const key='local-'+randomUUID(),requests=[],controls=[],samples=[],text=[],closed=[];
  const server=createServer(async(req,res)=>{
    const data=[];for await(const chunk of req)data.push(chunk);
    const record={path:req.url,method:req.method,auth:req.headers.authorization==='Bearer '+key,accept:req.headers.accept,
      body:JSON.parse(Buffer.concat(data)),extra:req.headers.cookie??req.headers['openai-organization']};
    if(req.url==='/v1/interrupt'){controls.push(record);res.writeHead(204);res.end();return;}
    const n=requests.push(record);res.on('close',()=>closed.push(n));reply(res,n,record);
  });
  await listenFixture(server);
  t.after(()=>{server.close();server.closeAllConnections();});
  const baseUrl=`http://127.0.0.1:${server.address().port}/v1`;
  const base=createModelProfile({baseUrl,modelId:'local',contextWindow:8192},key,{interrupt:grantControl});
  let valid=true,checks=0;
  const profile={...base,transport:Object.freeze({...requestPolicy({json:true,...policy}),stream}),
    checkSelection:async()=>{checks++;if(!valid)throw Error('FOLD_MODEL_DENIED');}};
  const reader=sampleReader();
  function send({controller,tools=false}={}){
    const data={...input('synthetic',s=>text.push(s)),meterScope:{}};
    if(controller)data.signal=controller.signal;
    return createResponder(profile,undefined,s=>samples.push(s),tools?[{id:'fold_sample',manual:'local',loaded:true,version:'1',readers:[reader.reader]}]:[],undefined,tools)(data);
  }
  return {requests,controls,closed,samples,text,send,reader,profile,change:()=>{valid=false;},checks:()=>checks};
}
check('JSON unicode byte split and usage, DTO only',async t=>{
  const h=await harness(t,r=>{const b=Buffer.from(JSON.stringify(result('潮汐🌊')));r.writeHead(200,{'content-type':'application/json'});const i=b.indexOf(Buffer.from('潮'));r.write(b.subarray(0,i+1));r.end(b.subarray(i+1));});
  assert.equal(await h.send(),'潮汐🌊');const [q]=h.requests;
  assert.equal(q.auth,true);assert.equal(q.method,'POST');assert.equal(q.path,'/v1/chat/completions');assert.equal(q.accept,'application/json');assert.equal(q.extra,undefined);
  assert.equal(q.body.stream,false);for(const k of ['requestId','stream_options','authorization','transport'])assert(!Object.hasOwn(q.body,k));
  assert.deepEqual(h.samples[0].usage,{input:70,output:4,cacheRead:20,cacheWrite:null});
});
check('JSON tool roundtrip keeps the original ID and per-hop controls distinct',async t=>{
  const h=await harness(t,(r,n)=>json(r,n===1?result(null,[tool]):result()),{interrupt:true});
  assert.equal(await h.send({tools:true}),'answer');assert.equal(h.requests.length,2);assert.equal(h.reader.count(),1);
  const [first,last]=h.requests.map(r=>r.body);assert.notEqual(first.requestId,last.requestId);
  assert.equal(last.stream,false);assert.equal(last.messages.at(-2).tool_calls[0].id,'pc1');assert.equal(last.messages.at(-1).tool_call_id,'pc1');
  assert.equal(last.messages.at(-1).content,'S6_BLUE_41');assert.equal(h.checks(),2);assert.equal(h.controls.length,0);
});
for(const [label,reply,code,stream=false] of [
  ['HTML on 200',r=>r.end('<h1>secret</h1>'),'INVALID_RESPONSE'],
  ['JSON truncation',r=>{r.writeHead(200,{'content-type':'application/json'});r.end('{"choices":[');},'INVALID_RESPONSE'],
  ['JSON error hidden in stop',r=>json(r,{...result(),error:{message:'secret'}}),'INVALID_RESPONSE'],
  ['gateway incomplete',r=>json(r,{...result(),vcp_incomplete:true}),'GATEWAY_ERROR'],
  ['two choices',r=>json(r,{choices:[...result().choices,...result().choices]}),'INVALID_RESPONSE'],
  ['missing finish',r=>{const v=result();delete v.choices[0].finish_reason;json(r,v);},'INVALID_RESPONSE'],
  ['wrong message role',r=>{const v=result();v.choices[0].message.role='user';json(r,v);},'INVALID_RESPONSE'],
  ['duplicate tool ID',r=>json(r,result(null,[tool,tool])),'INVALID_RESPONSE'],
  ['SSE wrong mime',r=>json(r),'INVALID_STREAM',true],
  ['SSE premature end',r=>{sse(r);r.end(frame('partial',null)+done);},'INCOMPLETE',true],
  ['SSE conflicting finish',r=>{sse(r);r.end(frame('x','stop')+frame('y','stop')+done);},'INVALID_STREAM',true],
  ['handoff denied',r=>{r.setHeader('x-vcp-tool-loop-handoff','1');json(r);},'INVALID_RESPONSE'],
  ['overflow JSON',r=>json(r,result('z'.repeat(4096))),'RESPONSE_LIMIT'],
  ['overflow SSE',r=>{sse(r);r.end(frame('z'.repeat(4096),'stop')+done);},'RESPONSE_LIMIT',true],
  ['redirect',r=>{r.writeHead(307,{location:'/redirected'});r.end();},'HTTP_307'],
  ...[401,403,429,500].map(n=>['status '+n,r=>{r.writeHead(n);r.end('do-not-expose');},'HTTP_'+n]),
])check(label+' fails closed; next generation recovers',async t=>{
  const h=await harness(t,(r,n)=>{if(n===1)return reply(r);if(stream){sse(r);r.end(frame('answer','stop')+done);}else json(r);},{maxBytes:2048},stream);
  await assert.rejects(h.send(),{message:code});assert.equal(h.requests.length,1);assert.equal(h.samples[0].outcome,'failed');
  assert.equal(await h.send(),'answer');assert.equal(h.requests.length,2);assert.equal(h.controls.length,0);
});
for(const mode of ['headers','idle','total'])check(mode+' timeout closes active data channel and targets only its remote id',async t=>{
  const h=await harness(t,r=>{if(mode==='headers')return;sse(r);r.write(frame('partial',null));
    if(mode==='total'){const timer=setInterval(()=>r.write(': beat\n\n'),15);r.on('close',()=>clearInterval(timer));}
  },{interrupt:true,[mode+'Ms']:320},mode!=='headers');
  await assert.rejects(h.send(),{message:'TIMEOUT'});
  await t.waitFor(()=>assert(h.closed.length===1&&h.controls.length===1));
  assert.deepEqual(h.controls[0].body,{requestId:h.requests[0].body.requestId});assert(h.controls[0].auth);assert.equal(h.requests.length,1);
});
for(const action of ['local','stop','switch','revoke'])check('abort in flight: '+action,async t=>{
  const h=await harness(t,()=>{},{interrupt:action!=='local'});const controller=new AbortController();
  const task=h.send({controller});await t.waitFor(()=>assert.equal(h.requests.length,1));
  if(action==='switch')h.change();
  if(action==='revoke')h.profile.revoke();else controller.abort('stop');
  await assert.rejects(task,{message:action==='revoke'?'FORBIDDEN':'ABORTED'});
  await t.waitFor(()=>assert.equal(h.closed.length,1));
  if(action==='stop')await t.waitFor(()=>assert.equal(h.controls.length,1));
  await sleep(60);assert.equal(h.controls.length,action==='stop'?1:0);
  if(action==='stop')assert.deepEqual(h.controls[0].body,{requestId:h.requests[0].body.requestId});
});
for(const action of ['retry','forbidden','declined','long','budget'])check('503 '+action,async t=>{
  const h=await harness(t,(r,n)=>{if(n>1)return json(r);if(action==='forbidden')h.change();
    r.writeHead(503,{'retry-after':action==='long'?'22':'0','x-should-retry':action==='declined'?'false':'true'});r.end();
  },{interrupt:true,totalMs:action==='budget'?150:4000});
  if(action==='retry'){assert.equal(await h.send(),'answer');assert.equal(h.requests.length,2);assert.deepEqual(h.requests[0],h.requests[1]);assert.equal(h.samples[0].attempts,2);}
  else {await assert.rejects(h.send(),{message:action==='forbidden'?'FORBIDDEN':action==='budget'?'TIMEOUT':'HTTP_503'});assert.equal(h.requests.length,1);}
  assert.equal(h.controls.length,0);
});
check('issuer options fail closed on unknown keys and invalid bounds',()=>{
  for(const v of [false,null,[],{json:1},{interrupt:'true'},{idleMs:-1},{totalMs:Infinity},{headersMs:0},{maxBytes:2**32},{url:'not allowed'}])assert.throws(()=>requestPolicy(v),/DENIED/);
});
check('JSON followup 503 never repeats a completed tool or its POST',async t=>{
  const h=await harness(t,(r,n)=>{if(n===1)return json(r,result(null,[tool]));r.writeHead(503,{'retry-after':'0'});r.end();});
  await assert.rejects(h.send({tools:true}),{message:'HTTP_503'});assert.equal(h.requests.length,2);assert.equal(h.reader.count(),1);
});
check('JSON profile drift at capability boundary withholds a tool',async t=>{
  const h=await harness(t,r=>{h.change();json(r,result(null,[tool]));});h.profile.checkAbility=h.profile.checkSelection;
  await assert.rejects(h.send({tools:true}));assert.equal(h.requests.length,1);assert.equal(h.reader.count(),0);
});
for(const [tag,delta,index] of [['bad choice',{content:'wrong'},1],['wrong role',{role:'user',content:'wrong'},0],['legacy function',{content:'wrong',function_call:{name:'x',arguments:'{}'}},0],['refusal',{content:'wrong',refusal:'not available'},0]])check('SSE rejects '+tag,async t=>{
  const h=await harness(t,r=>{sse(r);r.end('data: '+JSON.stringify({choices:[{index,delta,finish_reason:'stop'}]})+'\n\n'+done);},{},true);
  await assert.rejects(h.send(),{message:'INVALID_STREAM'});assert(!h.text.includes('wrong'));assert.equal(h.requests.length,1);
});
check('standalone single issuer without launcher manifest, credential drift, queue stamps and revocation',async t=>{
  const root=await mkdtemp(join(tmpdir(),'s12c-single-'));
  t.after(()=>rm(root,{force:true,recursive:true,maxRetries:4}));
  const dir=join(root,'Agents','Synthetic');await mkdir(dir,{recursive:true});
  let origin;const key='single-'+randomUUID();let open=true;const records=[];
  const server=createServer(async(req,res)=>{const data=[];for await(const b of req)data.push(b);
    records.push({auth:req.headers.authorization==='Bearer '+key,body:JSON.parse(Buffer.concat(data))});json(res);});
  await listenFixture(server);t.after(()=>{server.close();server.closeAllConnections();});origin=`http://127.0.0.1:${server.address().port}`;
  const topic={ownerType:'agent',ownerId:'Synthetic',topicId:'T'};
  const settings=modelAccess(root,(scope,owner,service,epoch)=>{
    assert.equal(service,'sim');assert.equal(epoch,9);assert.deepEqual(scope,topic);
    return {policy:digest([scope,service,epoch,origin,key]),select:()=>open?{origin,key,models:['local'],protocol:requestPolicy({json:true})}:undefined};
  })(topic,{},'sim',9);
  const set=async (mode,overrides={})=>{
    await writeFile(join(dir,'config.json'),JSON.stringify({topics:[{id:'T'}],model:'local',streamOutput:mode}));
    await writeFile(join(root,'settings.json'),JSON.stringify({vcpServerUrl:origin+'/v1',vcpApiKey:key,...overrides}));
  };
  await set('false');const saved=await settings.resolve();assert(!JSON.stringify(saved).includes(key));
  const send=createResponder(saved.profile);assert.equal(await send(input('one')),'answer');
  assert(records[0].auth);assert.equal(records[0].body.stream,false);assert.equal(records[0].body.requestId,undefined);
  await set(true);const other=await settings.resolve();assert.equal(saved.binding,other.binding);assert.notEqual(saved.preset,other.preset);
  await assert.rejects(send(input('changed')),{message:'FORBIDDEN'});
  for(const patch of [{vcpApiKey:'wrong'},{vcpServerUrl:origin+'/v1/interrupt'},{enableVcpToolInjection:'true'}]){
    await set(false,patch);await assert.rejects(settings.resolve(),/DENIED/);
  }
  await set('not-bool');await assert.rejects(settings.resolve(),/DENIED/);
  await set(false);open=false;await assert.rejects(send(input('denied')),{message:'FORBIDDEN'});
  open=true;saved.profile.revoke();await assert.rejects(send(input('revoked')),{message:'FORBIDDEN'});
  assert.equal(records.length,1);
});
check('interruption during the 503 wait makes neither retry nor control request',async t=>{
  const h=await harness(t,r=>{r.writeHead(503,{'retry-after':'1'});r.end();},{interrupt:true});
  const controller=new AbortController();const job=h.send({controller});await t.waitFor(()=>assert.equal(h.closed.length,1));
  await sleep(80);controller.abort('stop');await assert.rejects(job,{message:'ABORTED'});await sleep(1100);
  assert.equal(h.requests.length,1);assert.equal(h.controls.length,0);
});
check('nested retry cannot multiply two 503s',async t=>{
  const h=await harness(t,r=>{r.writeHead(503,{'retry-after':'0'});r.end();});
  await assert.rejects(h.send(),{message:'HTTP_503'});assert.equal(h.requests.length,2);
});
check('chat-only credential cannot be borrowed by control even if mode requests it',async t=>{
  const h=await harness(t,()=>{},{interrupt:true},false,false);
  const controller=new AbortController(),job=h.send({controller});await t.waitFor(()=>assert.equal(h.requests.length,1));
  controller.abort('stop');await assert.rejects(job,{message:'ABORTED'});await t.waitFor(()=>assert.equal(h.closed.length,1));
  await sleep(100);assert.equal(h.controls.length,0);
});
check('SSE fragmented content with trailing separate usage snapshot',async t=>{
  const h=await harness(t,r=>{sse(r);const data=Buffer.from(frame('🌊','stop')+'data: '+JSON.stringify({choices:[],usage})+'\n\n'+done);
    const split=data.indexOf(Buffer.from('🌊'))+2;r.write(data.subarray(0,split));r.end(data.subarray(split));},{},true);
  assert.equal(await h.send(),'🌊');assert.equal(h.samples[0].usage.cacheRead,20);
});
check('control authority is exact, revoked with chat, and cannot follow a changed origin',()=>{
  const baseUrl='http://127.0.0.1:19239/v1';
  const a=createModelProfile({baseUrl,modelId:'sample',contextWindow:4096},'synthetic',{interrupt:true});
  assert.equal(a.authorize(baseUrl+'/interrupt'),'Bearer synthetic');
  for(const url of [baseUrl+'/interrupt?extra',baseUrl+'/models',baseUrl.replace('19239','19240')+'/interrupt'])assert.throws(()=>a.authorize(url),/FORBIDDEN/);
  a.revoke();assert.throws(()=>a.authorize(baseUrl+'/interrupt'),/FORBIDDEN/);
});
