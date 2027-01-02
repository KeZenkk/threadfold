import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeResponse,nativeBody} from '../runtime/vendor-wire.mjs';
import {createModelProfile,modelEndpoint} from '../runtime/model-profile.mjs';
const g={candidates:[{content:{parts:[{functionCall:{name:'fc',args:{}}}]}}]};
const a=[{type:'message_start',message:{role:'assistant'}},{type:'content_block_start',index:0,content_block:{type:'tool_use',id:'a1',name:'fc',input:{}}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'tool_use'}}];
for(const [label,api,events,code] of [['lost finish','gemini',[g]],['lost stop','anthropic',a],['error after tool','anthropic',[...a,{type:'error',error:{}}]],['blocked','gemini',[{promptFeedback:{blockReason:'SAFETY'}}]],['truncated','gemini',[{candidates:[{finishReason:'MAX_TOKENS'}]}],'OUTPUT_LIMIT'],['multiple','gemini',[{candidates:[{},{}]}]],['post-stop data','anthropic',[...a,{type:'message_stop'},{}]]])test(label,async()=>{
  const data=events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('');let fault,read='';
  const res=nativeResponse(new Response(data).body,api,true,100000,c=>fault=c);
  await assert.rejects(async()=>{for await(const chunk of res)read+=chunk.toString()});
  assert.equal(fault,code??'INVALID_RESPONSE');assert(!read.includes('tool_calls'));
});
for(const nativeApi of ['anthropic','gemini'])test(nativeApi+' route binding',()=>{
  const config={baseUrl:'http://127.0.0.1:32321/v1',modelId:'test',contextWindow:8192};
  const p=createModelProfile(config,'demo-key-123',{nativeApi,nativeStream:true});
  assert(p.authorize(modelEndpoint(p)));assert.throws(()=>p.authorize(config.baseUrl+'/chat/completions'));assert.throws(()=>p.authorize(modelEndpoint(p)+'&redirect=1'));
  const b={model:'test',stream:true,messages:[{role:'user',content:'hello'}],reasoning_effort:'2048',max_tokens:4096};
  const doc=JSON.parse(nativeBody({...p,desktop:true,transport:{}},b));
  if(nativeApi==='gemini')assert.deepEqual(doc.generationConfig.thinkingConfig,{thinkingBudget:2048,includeThoughts:true});
  else assert.equal(doc.thinking.budget_tokens,2048);
  p.revoke();assert.throws(()=>p.authorize(modelEndpoint(p)));
});
