import test from 'node:test';
import a from 'node:assert/strict';
import {setup} from './desktop-retry-fixture.mjs';
import {decision} from '../runtime/upstream.mjs';
const scope={itemId:'A1',topicId:'topic_river'};
const error=(res,code,reason,headers={})=>{res.writeHead(code,headers).end(JSON.stringify({error:{code:reason,message:'fixture-secret-never-display'}}));return true;};
for(const [status,reason,headers,match] of [[429,'insufficient_quota',{},/额度/],[429,'rate_limit_error',{'x-should-retry':'false'},/停止重试/],[401,'invalid_api_key',{},/密钥/],[400,'context_length_exceeded',{},/上下文/],[503,'busy',{'retry-after':'1200'},/超过本次时限/]])test('no retries on '+reason,async t=>{
 let n=0;const f=await setup(t,0,{handle(req,res){if(req.url!='/v1/responses')return false;n++;return error(res,status,reason,headers)}});
 const row=(await f.send('test')).at(-1);a.equal(n,1);a.equal(row.finishReason,'failed');a.match(row.content,match);a.match(row.content,new RegExp('HTTP '+status));a.doesNotMatch(row.content,/fixture-secret/);
 await f.reopen();a.deepEqual((await f.window().host.readRows(scope)).at(-1),row);
});
test('HTTP recovery: after tool use only retry frozen second request',async t=>{
 const bodies=[];let failed=false;
 const f=await setup(t,0,{wire:b=>bodies.push(b),handle(req,res){if(req.url==='/v1/responses'&&bodies.length===2){failed=true;return error(res,429,'rate_limit_error',{'retry-after':'1'});}return false;}});
 const start=Date.now();const row=(await f.send('3x7')).at(-1);a.ok(failed);a.equal(bodies.length,3);a.deepEqual(bodies[1],bodies[2]);a.equal(bodies[1].input.filter(x=>x.type==='function_call_output').length,1);a.equal(row.finishReason,'completed');a.ok(row.content.includes('21'));a.ok(Date.now()-start>=990);
});
for(const api of ['gemini','anthropic','chat'])test('four adapters: '+api+' reuses POST then surfaces final HTTP',async t=>{
 const b=[];const f=await setup(t,0,{handle(req,res,body){if(req.url.startsWith('/v1/threadfold'))return false;b.push(body);return b.length===1?error(res,502,'busy'):error(res,403,'permission_denied')}});
 if(api==='chat')await f.chatModels(['synthetic']);else await f.native({synthetic:api});
 const row=(await f.send('try')).at(-1);a.equal(b.length,2);a.deepEqual(b[0],b[1]);a.match(row.content,/HTTP 403.*重试 1 次/);
});
test('backoff, retry-after and limit',()=>{
 const d=(n,h={})=>decision({status:429,headers:new Headers(h)},'',n,600000);
 a.deepEqual([0,1,2,3,4].map(n=>d(n).wait),[750,1500,3000,6000,12000]);a.equal(d(5).report.end,'limit');a.equal(d(0,{'retry-after':'17'}).wait,17000);a.equal(d(0,{'retry-after-ms':'1850'}).wait,1850);a.ok(d(0,{'retry-after':new Date(Date.now()+9000).toUTCString()}).wait>7000);
});
test('six requests on repeated 429 and visible countdown',async t=>{
 let n=0;const f=await setup(t,0,{handle(req,res){if(req.url!='/v1/responses')return false;n++;return error(res,429,'rate_limit_error')}});
 const {host,event}=f.window();const topic={ownerType:'agent',ownerId:'A1',topicId:'topic_river'};const {pilot}=await host.view(event,undefined,0,topic);
 let done=false;const sent=f.send('retry').finally(()=>done=true);let ack=0,logs=[];
 while(!done){const {frame}=await host.view(event,pilot,ack,topic);if(frame){ack++;for(const turn of frame.turns)if(turn.retryStatus)logs.push(turn.retryStatus);}}
 const row=(await sent).at(-1);a.equal(n,6);a.match(row.content,/HTTP 429.*重试 5 次/);a.doesNotMatch(row.content,/fixture-secret/);a.ok(logs.some(x=>x.endsWith('5/5')),JSON.stringify(logs));await f.reopen();a.deepEqual((await f.window().host.readRows(scope)).at(-1),row);
});

test('failed tool follow-up survives reload but never replays the diagnostic into next model context',async t=>{
 const wire=[];let deny=true;
 const f=await setup(t,0,{wire:b=>wire.push(b),handle(req,res){if(req.url!=='/v1/responses'||wire.length===1||!deny)return false;return error(res,429,'rate_limit_error',{'x-should-retry':'false'})}});
 const row=(await f.send('calculate')).at(-1);a.match(row.content,/HTTP 429.*工具/);a.equal(row.assistantSegments.filter(i=>i.tool_calls).length,1);
 await f.reopen();a.deepEqual((await f.window().host.readRows(scope)).at(-1),row);
 deny=false;await f.send('next');a.doesNotMatch(JSON.stringify(wire.at(-1)),/HTTP 429|fixture-secret/);
});
test('after streaming bytes, no automatic POST replay',async t=>{
 let n=0;const f=await setup(t,0,{stream:true,handle(req,res){if(req.url!=='/v1/chat/completions')return false;n++;res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({id:'chatcmpl-abc',model:'synthetic',choices:[{index:0,delta:{role:'assistant',content:'half'},finish_reason:null}]})+'\n\n');return true;}});
 await f.chatModels(['synthetic']);const row=(await f.send('hello')).at(-1);a.equal(n,1);a.equal(row.finishReason,'failed');
});
test('temporary status allowlist, stop on final refusal',()=>{
 for(const status of [408,429,500,502,503,504,529]){const r={status,headers:new Headers()};a.ok(decision(r,'',4,60000).wait>0);a.equal(decision(r,'',5,60000).report.end,'limit');}
 for(const status of [400,401,402,403,404,413,422])a.equal(decision({status,headers:new Headers()},'',0,60000).report.end,'terminal');
});
