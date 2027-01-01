import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createModelProfile} from '../runtime/model-profile.mjs';
import {createRequestMeter} from '../runtime/request-meter.mjs';
import {chatProvider} from '../runtime/chat-provider.mjs';
import {responseEvents} from '../runtime/responses.mjs';

async function exchange(t,stream,status='completed') {
  const sent=[],reports=[];
  const server=createServer(async(req,res)=>{
    let body='';for await(const buf of req)body+=buf;
    sent.push({path:req.url,body:JSON.parse(body)});
    const item={type:'message',role:'assistant',id:'msg_1',status:'completed',content:[{type:'output_text',text:'ok',annotations:[]}]};
    const response={id:'resp_1',object:'response',status,output:[item],usage:{input_tokens:100,output_tokens:3,input_tokens_details:{cached_tokens:80}}};
    if(!stream){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(response));}
    res.setHeader('Content-Type','text/event-stream');
    const send=event=>res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    send({type:'response.output_item.added',item:{...item,content:[]},output_index:0});
    send({type:'response.output_text.delta',output_index:0,delta:'ok'});
    send({type:'response.output_item.done',item,output_index:0});
    if(status!=='truncated')send({type:'response.'+status,response});
    res.end();
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.close());
  const baseUrl='http://127.0.0.1:'+server.address().port+'/v1';
  const base=createModelProfile({baseUrl,modelId:'demo',contextWindow:32768},'fixture-model-key',{responses:true});
  assert.throws(()=>base.authorize(baseUrl+'/chat/completions'));
  const profile={...base,desktop:true,nativeParams:{max_tokens:123,top_p:0.8},transport:{json:true,stream,headersMs:4000,idleMs:4000,totalMs:8000,maxBytes:32768}};
  const meter=createRequestMeter(x=>reports.push(x))({},'run');
  const provider=chatProvider(profile);
  const transport=provider.transport(AbortSignal.timeout(9000),meter);
  const events=transport.stream(provider.model,{messages:[{role:'system',content:'role',timestamp:0},{role:'user',content:'hello',timestamp:1}],tools:[{name:'project_forge',description:'',parameters:{type:'object',properties:{command:{type:'string'}},additionalProperties:true}}]});
  let text='';for await(const e of events)if(e.type==='text_delta')text+=e.delta;
  const final=await events.result();meter.finish('completed');
  assert.equal(sent.length,1,final.errorMessage);
  assert.equal(sent[0].path,'/v1/responses');
  const b=sent[0].body;
  assert.equal(b.stream,stream);assert.equal(b.store,false);assert.equal(b.input[0].content,'role');
  assert.equal(b.tools[0].strict,false);assert.equal(b.tools[0].name,'project_forge');
  assert.equal(b.tools[0].parameters.additionalProperties,true);
  assert.equal(b.max_output_tokens,123);assert.equal(b.top_p,0.8);
  for(const k of ['messages','max_tokens','stream_options','previous_response_id','conversation'])assert(!(k in b));
  if(status!=='completed'){assert.notEqual(final.stopReason,'stop');return;}
  assert.equal(final.stopReason,'stop',final.errorMessage);assert.equal(text,'ok');
  assert.deepEqual(reports[0].usage,{input:100,output:3,cacheRead:80,cacheWrite:null});
}
for(const stream of [true,false])test('Responses wire and usage stream='+stream,t=>exchange(t,stream));
test('missing terminal is not a successful answer',t=>exchange(t,true,'truncated'));
test('failed response is not a successful answer',t=>exchange(t,true,'failed'));
test('disagreeing tool identities or arguments fail before execution',()=>{
  const receive=responseEvents(null,()=>{},code=>{throw Error(code)});
  const item={type:'function_call',name:'project_forge',call_id:'c1',id:'fc_1',arguments:'{}'};
  receive({type:'response.output_item.done',output_index:0,item});
  assert.throws(()=>receive({type:'response.completed',response:{status:'completed',output:[{...item,arguments:'{"x":1}'}]}}),/INVALID_STREAM/);
});
