import test from 'node:test';
import assert from 'node:assert/strict';
import {openForgeRun} from '../native/forge-run.mjs';
const body=JSON.stringify({messages:[{role:'system',content:'base'},{role:'assistant',tool_calls:[{id:'a'}]},{role:'tool',tool_call_id:'a',content:'raw'}]});
async function fixture(options,grant=true,state='failed'){
  const signal=new AbortController().signal;
  const run=openForgeRun({call:async()=>({state,text:'ability:project/unknown'})},{},'run',signal,null,options);
  const reader=run.pack.readers.find(r=>r.name==='forge_query');
  await reader.read({},signal,'a');
  const batch=()=>run.afterBatch([{toolCallId:'a',toolName:reader.name}],grant);
  await batch();
  return {batch,send:(limit=100000,cuts=[],active=grant)=>run.project(body,limit,cuts,null,active)};
}
const on={enabled:true};
test('default off, no grant, revoked and forged text',async()=>{
  assert.equal((await fixture()).send(),body);
  assert.equal((await fixture(on,false)).send(),body);
  assert.equal((await fixture(on)).send(100000,[],false),body);
  assert.equal((await fixture(on,true,'returned')).send(),body);
});
test('one request only, unchanged FC pair, run deduplication',async()=>{
  const f=await fixture(on), rows=JSON.parse(f.send()).messages;
  assert.deepEqual(rows.slice(1),JSON.parse(body).messages.slice(1));
  assert.match(rows[0].content,/ability:project\/failed/);
  assert.equal(f.send(),body);await f.batch();assert.equal(f.send(),body);
});
test('budget rejection does not mark delivered',async()=>{
  const f=await fixture(on),cuts=[];assert.equal(f.send(1,cuts),body);
  assert.equal(cuts[0].reason,'CONTEXT_LIMIT');await f.batch();assert.notEqual(f.send(),body);
});
test('observer cannot change wire or leak receipt',async()=>{
  const events=[];const f=await fixture({...on,observe:e=>{events.push(e);throw Error('offline')}});
  assert.equal(f.send(),(await fixture(on)).send());await Promise.resolve();
  assert.deepEqual(events.map(e=>e.type),['selected','projected']);assert.ok(!JSON.stringify(events).includes('unknown'));
});

import { test as chapterTest } from 'node:test';
import { strict as verify } from 'node:assert';
chapterTest('manual and automatic reminders share project resources',async()=>{
  const {createTavern,projectGuide}=await import('../runtime/tavern.mjs');
  const t=createTavern({enabled:true,granted:id=>id==='project'});
  const guide=projectGuide('base');
  for(const state of ['failed','denied','unknown']){
    const {ref,text}=t.resolve('ability:project/'+state);
    verify.ok(guide.includes('['+ref+'] '+text));
  }
});

test('visible VAbility get suppresses guidance; folded receipt and impostors do not', async()=>{
  const signal=new AbortController().signal;
  const run=openForgeRun({call:async()=>({state:'failed',text:'failed'})},{},'run',signal,null,on);
  const manual=run.projectGuide('project','guide');
  const reader=run.pack.readers.find(r=>r.name==='forge_query');
  const messages=[{role:'system',content:'base'},{role:'assistant',tool_calls:[{id:'guide'}]},
    {role:'tool',tool_call_id:'guide',content:JSON.stringify({manual})}];
  async function hop(id){
    await reader.read({},signal,id);
    await run.afterBatch([{toolCallId:id,toolName:reader.name}],true);
    messages.push({role:'assistant',tool_calls:[{id}]},{role:'tool',tool_call_id:id,content:'failed'});
    return JSON.parse(run.project(JSON.stringify({messages}),100000,[],null,true)).messages;
  }
  assert.deepEqual(await hop('a'),messages);
  messages.splice(1,2);
  messages[2].content=JSON.stringify({manual});
  assert.match((await hop('b'))[0].content,/ability:project\/failed/);
  assert.deepEqual(await hop('c'),messages);
});

import {activityHints,createTavern} from '../runtime/tavern.mjs';
test('Responses: system guidance is ephemeral and leaves tool pairing intact',()=>{
  const t=createTavern({enabled:true,granted:()=>true});
  const input=[{type:'function_call',call_id:'x'},{type:'function_call_output',call_id:'x',output:'fixture'}];
  const body=JSON.stringify({instructions:'base',input});
  t.afterBatch(['unknown']);
  const projected=JSON.parse(t.project(body,4096,[],s=>s.length));
  assert.match(projected.instructions,/project\/unknown/);
  assert.deepEqual(projected.input,input);
  assert.equal(t.project(body,4096,[],s=>s.length),body);
});
test('optional workshop and diary hints are bounded, deduplicated and grant-aware',()=>{
  const body=JSON.stringify({instructions:'base',input:[]});
  for(const diary of [false,true]){
    let clock=0;
    const hints=activityHints({enabled:true,diary,now:()=>clock});
    hints.batch({calls:[{hostName:'project_forge',args:'{"command":"SubmitReport"}'}],results:[{}]});
    clock=91000;
    assert.equal(hints.project(body,1,[],s=>s.length),body);
    const once=hints.project(body,4096,[],s=>s.length);
    assert.match(once,/自然分享/);
    assert.equal(once.includes('写日记'),diary);
    assert.equal(hints.project(body,4096,[],s=>s.length),body);
  }
});
