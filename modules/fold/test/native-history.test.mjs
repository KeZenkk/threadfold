import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openHistory } from '../runtime/history.mjs';
import { openPilotPort } from '../native/session-port.mjs';
import { topic } from '../native/owner.mjs';
import { loopback, frame, done } from './fixtures/topic-loop.mjs';
const question = n => ({topic,trigger:'reply',message:{id:'msg_'+n,role:'user',name:'U',timestamp:10+n,attachments:[],content:'U'+n}});
const again = id => ({topic,trigger:'reply',immediate:true,removeFrom:id});
async function temp(t) {
  const dir=await fs.mkdtemp(join(tmpdir(),'pjomr-s3-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  return dir;
}
async function setup(t,extra,continuity) {
  const root=await temp(t);
  const {requests,profile}=await loopback(t,(res,n)=>n>2&&extra ? extra(res,n) : res.end(frame('A'+n,'stop')+done));
  const open=()=>openPilotPort(root,Number(new URL(profile('synthetic').config.baseUrl).port),{continuity});
  const p=await open();
  const idle=()=>t.waitFor(()=>assert(!p.active),{timeout:4000,interval:5});
  for(const n of [1,2]) { assert((await p.command('submit',question(n))).success); await idle(); }
  assert.deepEqual(p.readRows().map(r=>r.content),['U1','A1','U2','A2']);
  return {p,open,idle,requests};
}

test('S3 edit stable IDs, reject stale or forged rows, single-side deletion and reopen',async t=>{
  const {p,open,requests}=await setup(t);
  const base=p.readRows(),changed=structuredClone(base);
  changed[0].content='edited question';changed[1].content='edited answer';changed[1].updatedAt=101;
  assert.equal((await p.replaceRows(base,changed)).revision,5);
  await assert.rejects(p.replaceRows(base,[]),{code:'HISTORY_CONFLICT'});
  await assert.rejects(p.replaceRows(changed,[{...changed[0],role:'assistant'}]),{code:'UNSUPPORTED_EDIT'});
  assert.deepEqual(p.readRows(),changed);
  await p.replaceRows(changed,changed.slice(1,3));
  assert.deepEqual(p.readRows(),changed.slice(1,3));assert.equal(requests.length,2);
  await p.drain(); const reopened=await open();assert.deepEqual(reopened.readRows(),changed.slice(1,3));
  assert.equal((await reopened.command('submit',again(changed[1].id))).success,false);
  await reopened.replaceRows(reopened.readRows(),[]);assert.deepEqual(reopened.readRows(),[]);
  assert.equal((await reopened.command('submit',question(1))).code,'UNRESOLVED');
  assert.equal(requests.length,2);assert(await reopened.drain());
});
test('independent message deletion survives reopening and retains the original roles',async t=>{
  const {isModelId}=await import('../runtime/model-profile.mjs');
  assert(isModelId('aws/claude-5.5 opus-high'));
  const {p,open,requests}=await setup(t,null,{enabled:true,epoch:1,serviceId:randomUUID()});
  const rows=p.readRows();await p.replaceRows(rows,rows.slice(1,3));await p.drain();
  const cold=await open();
  assert.equal((await cold.command('submit',again(rows[1].id))).code,'QUESTION_REMOVED');
  assert((await cold.command('submit',question(3))).success);
  await t.waitFor(()=>assert(!cold.active));
  assert.deepEqual(requests[2].messages.filter(m=>m.role!=='system').map(m=>[m.role,m.content]),[['assistant','A1'],['user','U2'],['user','U3']]);
  await cold.drain();
});
test('S3 regeneration changes answer ID but keeps question, prompt excludes removed suffix',async t=>{
  const {p,open,idle,requests}=await setup(t);const before=p.readRows();
  const redo=again(before[1].id);assert((await p.command('submit',redo)).success);await idle();
  assert.deepEqual(requests[2].messages.filter(m=>m.role!=='system').map(m=>m.content),['U1']);
  const result=p.readRows();assert.deepEqual(result.map(r=>r.content),['U1','A3']);
  assert.equal(result[0].id,before[0].id);assert.notEqual(result[1].id,before[1].id);
  assert(!(await p.command('submit',redo)).success);assert.equal(requests.length,3);
  await p.drain();const reopened=await open();assert.deepEqual(reopened.readRows(),result);await reopened.drain();
});
test('S3 cancelling earlier regeneration restores both answers and ignores late data',async t=>{
  let held;const {p,open,idle,requests}=await setup(t,res=>{held=res;res.write(frame('part',null))});
  const before=p.readRows();assert((await p.command('submit',again(before[1].id))).success);
  await t.waitFor(()=>assert(held));await assert.rejects(p.replaceRows(before,[]),{code:'BUSY'});
  assert.equal((await p.command('stop',{topic,reply:p.active,retractWithinMs:0})).stale,false);
  held.end(frame('late','stop')+done);await idle();assert.deepEqual(p.readRows(),before);
  assert.equal(requests.length,3);await p.drain();const r=await open();assert.deepEqual(r.readRows(),before);await r.drain();
});
test('S3 empty answer rolls back earlier regeneration',async t=>{
  const {p,idle}=await setup(t,res=>res.end(frame('','stop')+done));const before=p.readRows();
  assert((await p.command('submit',again(before[1].id))).success);await idle();assert.deepEqual(p.readRows(),before);await p.drain();
});
test('S3 v1 unchanged on read, failed rename and interrupted replacement restore complete committed tail',async t=>{
  const dir=await temp(t),file=join(dir,'history.json');
  const turns=[1,2].map(i=>({runId:randomUUID(),requestId:randomUUID(),user:'u'+i,assistant:'a'+i,status:'completed'}));
  const raw=JSON.stringify({version:1,revision:4,turns});await fs.writeFile(file,raw);
  let fault=true;const h=await openHistory(dir,{...fs,rename:async(...args)=>{if(fault)throw Error('fixture-write');await fs.rename(...args)}});
  assert.equal(await fs.readFile(file,'utf8'),raw);
  await assert.rejects(h.revise(4,[]),/fixture-write/);assert.equal(await fs.readFile(file,'utf8'),raw);
  fault=false;const id=randomUUID();await h.regenerate(4,turns[0].runId,id);
  assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')).turns,turns);
  fault=true;await assert.rejects(h.finish(id,5,'completed','new'),/fixture-write/);
  const r=await openHistory(dir);assert.deepEqual(r.read(),{version:2,revision:6,turns});
  await fs.writeFile(file,raw);await assert.rejects(r.revise(6,[]),/HISTORY_CHANGED/);assert.equal(await fs.readFile(file,'utf8'),raw);
});
