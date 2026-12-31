import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { loopback, frame, done, toolReply, toolCall } from './fixtures/topic-loop.mjs';
import { openPilotPort } from '../native/session-port.mjs';
import { topic } from '../native/owner.mjs';

const name = 'fold_sample';
const question = n => ({topic,trigger:'reply',message:{id:'msg_tool_'+n,role:'user',timestamp:n,name:'U',attachments:[],content:'Q'+n}});
const call = (key, id='read_1', index=0) => toolCall(index,id,name,{key});
const check = (label,callback) => test('S6 '+label,{timeout:7500},callback);
const wait = (t,fn) => t.waitFor(fn,{interval:10,timeout:3500});
async function setup(t, respond, sampleTools=true) {
  const root = await fs.mkdtemp(join(tmpdir(),'pjomr-t-'));
  const continuity = {serviceId:randomUUID(),epoch:1,enabled:true};
  let port;
  const {requests,profile} = await loopback(t,respond);
  const endpoint = Number(new URL(profile('fixture').config.baseUrl).port);
  const open = async () => {
    if (port) assert(await port.drain());
    port = await openPilotPort(root,endpoint,{sampleTools,continuity});
    return port;
  };
  const disk = async () => JSON.parse(await fs.readFile(join(root,(await fs.readdir(root)).find(n=>n.startsWith('topic-')),'history.json'),'utf8'));
  t.after(async()=>{if(port&&!port.closed) await port.drain(); await fs.rm(root,{recursive:true,force:true,maxRetries:4});});
  const idle = () => wait(t,()=>assert(!port.active));
  const send = async n=>assert((await port.command('submit',question(n))).success);
  const p=await open();return {p,open,requests,disk,idle,send};
}
check('two posts, one reader call, one card; replay never reruns or sends tool data',async t=>{
  let held;
  const f=await setup(t,(res,n)=>{
    if(n===1) res.end(toolReply(call('blue'))+done);
    else if(n===2){held=res;res.write(frame('final',null));}
    else res.end(frame('OK','stop')+done);
  });
  await f.send(1);await wait(t,()=>assert(held));const {p,requests}=f;
  assert.deepEqual(requests[0].tools.map(x=>x.function.name),[name]);
  assert.equal(p.sampleReads,1);assert.equal(requests.length,2);
  const [model,result]=requests[1].messages.slice(-2);
  assert.equal(model.tool_calls[0].id,'read_1');assert.equal(result.tool_call_id,'read_1');
  assert.equal(result.role,'tool');assert.equal(result.content,'S6_BLUE_41');
  for(let i=0;i<2;i++){
    const view=await p.pull(p.subscribe(),0);
    const cards=view.turns[0].append.flatMap(x=>x.calls??[]);
    assert.deepEqual(cards.map(c=>[c.id,c.foldStatus]),[['read_1','ok']]);
  }
  held.end(frame('-ok','stop')+done);await f.idle();const a=p.readRows().at(-1);
  assert.equal(a.content,'final-ok');assert.equal(a.assistantSegments[0].tool_calls[0].id,'read_1');
  assert.deepEqual(a.assistantSegments[1],{content:'final-ok'});
  const disk=await f.disk();assert.doesNotMatch(JSON.stringify(disk),/S6_BLUE_41|thought_signature|reasoning_content/);
  assert.deepEqual(disk.turns[0].cards,[{id:'read_1',name,key:'blue',state:'ok',value:41}]);
  const next=await f.open();assert.deepEqual(next.readRows().at(-1),a);assert.equal(next.sampleReads,0);assert.equal(requests.length,2);
  await f.send(2);await f.idle();assert.equal(requests.length,3);
  assert.deepEqual(requests[2].messages.slice(1).map(x=>x.content),['Q1','final-ok','Q2']);
  assert.doesNotMatch(JSON.stringify(requests[2].messages),/read_1|tool_calls|fold_sample|S6_BLUE_41/);
  console.log('S6 POSTs=2 reads=1 replay=0 next=clean');
});
check('failed reader: no diagnostics, no second dispatch, durable failed card',async t=>{
  const f=await setup(t,res=>res.end(toolReply(call('missing'))+done));await f.send(1);await f.idle();
  const doc=await f.disk();assert.equal(f.requests.length,1);assert.equal(f.p.sampleReads,1);
  assert.equal(doc.turns[0].status,'failed');assert.equal(doc.turns[0].cards[0].state,'failed');
  assert.doesNotMatch(JSON.stringify(doc),/PRIVATE_DIAGNOSTIC|node_modules/);
  const p=await f.open();assert.equal(p.readRows()[1].assistantSegments[0].tool_calls[0].foldStatus,'failed');
});
check('active stop aborts delayed reader before continuation',async t=>{
  const f=await setup(t,res=>res.end(toolReply(call('slow'))+done));await f.send(1);await wait(t,()=>assert.equal(f.p.sampleReads,1));
  assert((await f.p.command('stop',{topic,reply:f.p.active,retractWithinMs:0})).success);await f.idle();
  const row=(await f.disk()).turns[0];assert.equal(row.status,'cancelled');assert.equal(row.cards[0].state,'cancelled');
  assert.equal(f.requests.length,1);assert(!row.assistant);
});
for(const [label,calls,enabled] of [
  ['duplicate IDs',[call('blue'),call('amber','read_1',1)],true],
  ['invalid second argument',[call('blue'),call('other','read_2',1)],true],
  ['undeclared tool',[toolCall(0,'fake','not_granted',{})],true],
  ['default disabled',[call('blue')],false],
]) check(label+' denied before any read',async t=>{
  const f=await setup(t,res=>res.end(toolReply(...calls)+done),enabled);await f.send(1);await f.idle();
  assert.equal(f.requests.length,1);assert.equal(f.p.sampleReads,0);
  const row=(await f.disk()).turns[0];assert.equal(row.status,'failed');assert(!row.cards);
});
check('two distinct calls preserve pairing; replay and later edits do not execute again',async t=>{
  const f=await setup(t,(res,n)=>res.end((n===1?toolReply(call('blue'),call('amber','read_2',1)):frame('result','stop'))+done));
  await f.send(1);await f.idle();assert.equal(f.p.sampleReads,2);assert.equal(f.requests.length,2);
  const result=f.requests[1].messages.filter(m=>m.role==='tool').map(m=>[m.tool_call_id,m.content]);
  assert.deepEqual(result,[['read_1','S6_BLUE_41'],['read_2','S6_AMBER_73']]);
  const before=f.p.readRows();const cards=before[1].assistantSegments.flatMap(s=>s.tool_calls??[]);
  assert.deepEqual(cards.map(c=>[c.id,c.foldValue]),[['read_1',41],['read_2',73]]);
  const forged=structuredClone(before);forged[1].assistantSegments[0].tool_calls[0].foldValue=12;
  await assert.rejects(f.p.replaceRows(before,forged),{code:'UNSUPPORTED_EDIT'});
  const p=await f.open();assert.deepEqual(p.readRows(),before);
  const edited=structuredClone(before);
  edited[1].assistantSegments.at(-1).content=edited[1].content='Edited answer';
  await p.replaceRows(before,edited);assert.deepEqual(p.readRows(),edited);
  await p.replaceRows(edited,[edited[0]]);assert.equal((await f.disk()).turns[0].cards,undefined);
  assert.equal(p.sampleReads,0);assert.equal(f.requests.length,2);
});
check('grant revoked during delayed read cannot deliver tool data or a second request',async t=>{
  const f=await setup(t,res=>res.end(toolReply(call('slow'))+done));
  await f.send(1);await wait(t,()=>assert.equal(f.p.sampleReads,1));assert(await f.p.revokeContinuity());await f.idle();
  const doc=await f.disk();assert(doc.replay.revoked);assert(!doc.turns[0].cards);assert.equal(f.requests.length,1);
  assert.doesNotMatch(JSON.stringify(doc),/S6_SLOW_19/);
});
check('regeneration does not inherit previous receipts',async t=>{
  const f=await setup(t,(res,n)=>res.end((n===1?toolReply(call('amber')):frame('end'+n,'stop'))+done));
  await f.send(1);await f.idle();const rows=f.p.readRows();assert(rows[1].assistantSegments);
  assert((await f.p.command('submit',{topic,trigger:'reply',immediate:true,removeFrom:rows[1].id})).success);
  await f.idle();assert.equal(f.p.sampleReads,1);assert.equal(f.requests.length,3);
  assert(!f.p.readRows()[1].assistantSegments);assert(!(await f.disk()).turns[0].cards);
});
