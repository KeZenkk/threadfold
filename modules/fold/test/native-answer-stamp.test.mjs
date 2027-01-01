import test from 'node:test';
import a from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {sandbox,scope,topic} from './fixtures/helium.mjs';
import {frame,done} from './fixtures/topic-loop.mjs';
import {parseHistory} from '../runtime/history.mjs';
import {toRows} from '../native/project-view.mjs';

async function setup(t){
  const p=await sandbox(t,(_,n)=>new Response(frame('reply'+n,'stop')+done,{headers:{'content-type':'text/event-stream'}}));
  await p.save({name:'海盐七号',systemPrompt:'fixed'});
  const h=await p.create();
  return {p,h};
}
const clock=(m,min,max=Date.now())=>a(Number.isSafeInteger(m.timestamp)&&m.timestamp>=min&&m.timestamp<=max);
test('assistant stamp: stable name and identity on live, committed and cold reads; rename without policy drift',async t=>{
  const {p,h}=await setup(t);const start=Date.now();a((await p.send('first')).success);
  const first=await h.readRows(scope);a.equal(first[1].agentId,'Maple');a.equal(first[1].name,'海盐七号');clock(first[1],start);
  await p.save({name:'蓝鹭'});a((await p.send('second')).success);
  const rows=await h.readRows(scope);a.deepEqual(rows.slice(0,2),first);a.equal(rows[3].name,'蓝鹭');
  a(!/海盐七号|蓝鹭|assistantStamp/.test(JSON.stringify(p.wire)));a.match(JSON.stringify(p.wire[1].body.messages),/reply1/);
  a.deepEqual(await h.inspectRows(scope),rows);const cold=await p.open();a.deepEqual(await cold.readRows(scope),rows);
  p.policy.epoch++;const switched=await p.open();a.deepEqual(await switched.readRows(scope),rows);a((await p.send('third')).success);a.doesNotMatch(JSON.stringify(p.wire.at(-1).body),/reply1|reply2/);
});
test('assistant stamp: immutable under edit and removed with answer',async t=>{
  const {p,h}=await setup(t);await p.send('first');const rows=await h.readRows(scope);clock(rows[1],1);
  for(const patch of [{name:'X'},{timestamp:1},{agentId:'X'}])await a.rejects(h.replaceRows(rows,[rows[0],{...rows[1],...patch}],scope),/UNSUPPORTED_EDIT/);
  const next=[rows[0],{...rows[1],updatedAt:rows[1].timestamp+8000,content:'changed'}];await h.replaceRows(rows,next,scope);a.deepEqual(await h.inspectRows(scope),next);
  await h.replaceRows(next,[rows[0]],scope);a.deepEqual(await h.inspectRows(scope),[rows[0]]);a.equal(p.wire.length,1);
});
test('assistant stamp: successful replacement gets a fresh run stamp',async t=>{
  const {p,h}=await setup(t);await p.send('first');const rows=await h.readRows(scope);await p.save({name:'灯塔'});
  const wc=p.context.getWindow().webContents;const from=Date.now();
  const ack=await h.route({sender:wc,senderFrame:wc.mainFrame},'submit',{topic,removeFrom:rows[1].id,trigger:'reply',immediate:true},()=>a.fail('fallback'));
  a(ack.success);await t.waitFor(()=>a(!h.active),{timeout:6000,interval:10});const next=await h.inspectRows(scope);a.deepEqual(next[0],rows[0]);a.notEqual(next[1].id,rows[1].id);clock(next[1],from);a.equal(next[1].name,'灯塔');a.equal(next[1].content,'reply2');
});
test('assistant stamp: no guessed timestamp for old data; reject invalid stamps',()=>{
  const old={requestId:randomUUID(),runId:randomUUID(),user:'q',assistant:'a',status:'completed',assistantUpdatedAt:1000};
  const read=turn=>parseHistory(JSON.stringify({version:2,revision:2,turns:[turn]})).turns;
  const rows=toRows(read(old),()=>({name:'User',id:'q',timestamp:234,at:456}),topic);a.equal(rows[1].timestamp,undefined);a.equal(rows[1].agentId,'Maple');
  for(const assistantStamp of [null,{name:'x',at:0},{name:[],at:1},{name:'x'.repeat(181),at:1},{name:'x',at:1,agentId:'other'}])a.throws(()=>read({...old,assistantStamp}),/INVALID_HISTORY/);
});
