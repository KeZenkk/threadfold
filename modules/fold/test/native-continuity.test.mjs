import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {topic} from '../native/owner.mjs';
import {openPilotPort} from '../native/session-port.mjs';
import {openHistory} from '../runtime/history.mjs';
import {loopback,frame,done} from './fixtures/topic-loop.mjs';

const question=n=>({topic,trigger:'reply',message:{id:'msg_s5_'+n,name:'U',role:'user',content:'U'+n,timestamp:n,attachments:[]}});
const redo=id=>({topic,immediate:true,trigger:'reply',removeFrom:id});
const check=(name,fn)=>test('S5 '+name,{timeout:12000},fn);
async function fixture(t, hold=0) {
  const root=await fs.mkdtemp(join(tmpdir(),'pjomr-s5-'));
  const grant={enabled:true,epoch:1,serviceId:randomUUID()};
  let p,held;
  const {requests,profile}=await loopback(t,(res,n)=>{
    if(n===hold){held=res;res.write(frame('unfinished',null));return;}
    res.end(frame('A'+n,'stop')+done);
  });
  const port=Number(new URL(profile('synthetic').config.baseUrl).port);
  t.after(async()=>{if(p&&!p.closed)await p.drain();await fs.rm(root,{recursive:true,force:true,maxRetries:4})});
  const idle=()=>t.waitFor(()=>assert(!p.active),{timeout:3000,interval:5});
  async function open(continuity,endpoint=port,historyFactory){
    if(p&&!p.closed)assert(await p.drain());
    p=await openPilotPort(root,endpoint,{continuity,historyFactory});return p;
  }
  async function send(n){const count=requests.length;assert((await p.command('submit',question(n))).success);await idle();assert.equal(requests.length,count+1);assert.equal(p.readRows().at(-1).content,'A'+(count+1))}
  const wire=()=>requests.map(r=>r.messages.filter(m=>m.role!=='system').map(m=>m.content));
  const disk=async()=>JSON.parse(await fs.readFile(join(root,(await fs.readdir(root)).find(s=>s.startsWith('topic-')),'history.json'),'utf8'));
  return {grant,open,send,requests,idle,wire,disk,port,held:()=>held};
}
check('same service, owner and epoch: real outbound history and regenerate after reopen',async t=>{
  const f=await fixture(t);let p=await f.open(f.grant);await f.send(1);await f.send(2);const before=p.readRows();
  p=await f.open(f.grant);assert.deepEqual(p.readRows(),before);assert.equal(f.requests.length,2);await f.send(3);
  assert.deepEqual(f.wire()[2],['U1','A1','U2','A2','U3']);
  assert((await p.command('submit',redo(before[3].id))).success);await f.idle();assert.deepEqual(f.wire()[3],['U1','A1','U2']);
  await f.open(f.grant);await f.send(5);assert.deepEqual(f.wire()[4],['U1','A1','U2','A4','U5']);
  const meta=(await f.disk()).replay;assert.equal(meta.runs.length,3);assert(!JSON.stringify(meta).includes(f.grant.serviceId));
  console.log('approved',JSON.stringify(f.wire()));
});
check('no opt-in, then opt-in: no backfill, no forged old run or topic',async t=>{

  const f=await fixture(t);await f.open();await f.send(1);await f.open();await f.send(2);
  const p=await f.open(f.grant);const rows=p.readRows();assert.equal(rows.length,4);
  assert.equal((await p.command('submit',redo(rows[1].id))).code,'FORBIDDEN');
  assert(!(await p.command('submit',{...question(4),continuity:f.grant})).success);
  assert(!(await p.command('submit',{...question(4),topic:{...topic,ownerId:'Other'}})).success);
  await f.send(3);await f.open(f.grant);await f.send(4);assert.deepEqual(f.wire(),[['U1'],['U2'],['U3'],['U3','A3','U4']]);
});
check('missing, malformed, changed account or different endpoint never send old history',async t=>{
  const f=await fixture(t);const other=await loopback(t,r=>r.end(frame('other','stop')+done));
  await f.open(f.grant);await f.send(1);
  await assert.rejects(f.open({...f.grant,serviceId:''}),/INVALID_GRANT/);
  for(const [grant,port] of [[undefined,f.port],[{...f.grant,serviceId:randomUUID()},f.port],[f.grant,Number(new URL(other.profile('test').config.baseUrl).port)]]){
    const p=await f.open(grant,port);const rows=p.readRows();assert.equal(rows.length,2);
    for(const body of [question(2),redo(rows[1].id)])assert.equal((await p.command('submit',body)).code,'FORBIDDEN');
  }
  assert.equal(f.requests.length,1);assert.equal(other.requests.length,0);
});
check('revocation cancels live, denies old token on restart and stale queue on fresh approval',async t=>{
  const f=await fixture(t,2);let p=await f.open(f.grant);await f.send(1);
  assert((await p.command('submit',question(2))).success);await t.waitFor(()=>assert(f.held()));
  const q=await p.command('submit',question(3));assert(q.queued);
  await p.revokeContinuity();await f.idle();assert.equal((await p.command('submit',question(4))).code,'FORBIDDEN');
  p=await f.open(f.grant);assert.equal((await p.command('resume',{topic})).code,'FORBIDDEN');
  assert.equal((await p.command('submit',redo(p.readRows()[1].id))).code,'FORBIDDEN');
  p=await f.open({...f.grant,epoch:2});assert.equal((await p.command('resume',{topic})).code,'FORBIDDEN');
  assert((await p.command('withdraw',{topic,id:q.id})).success);await f.send(4);assert.deepEqual(f.wire()[2],['U4']);
  p=await f.open(f.grant);assert.equal((await p.command('submit',question(5))).code,'FORBIDDEN');assert.equal(f.requests.length,3);
});
check('persisted edits replace prior text; one-sided deletion preserves answer but never replays stopped partial',async t=>{
  const f=await fixture(t,3);const p=await f.open(f.grant);await f.send(1);await f.send(2);
  const base=p.readRows(),next=structuredClone(base);next[1].content='updated';next.splice(2,1);await p.replaceRows(base,next);
  assert((await p.command('submit',question(3))).success);await t.waitFor(()=>assert(f.held()));
  assert((await p.command('stop',{topic,reply:p.active,retractWithinMs:0})).success);
  await f.open(f.grant);await f.send(4);assert.deepEqual(f.wire()[3],['U1','updated','A2','U4']);
});
check('matching grant does not auto-send queue; resume uses authorized pairs only',async t=>{
  const f=await fixture(t,2);let p=await f.open(f.grant);await f.send(1);
  await p.command('submit',question(2));await t.waitFor(()=>assert(f.held()));
  assert((await p.command('submit',question(3))).queued);
  p=await f.open(f.grant);assert.equal(f.requests.length,2);
  assert((await p.command('resume',{topic})).success);
  await t.waitFor(()=>assert.equal(f.requests.length,3));await f.idle();
  assert.deepEqual(f.wire()[2],['U1','A1','U3']);
});
check('revoked on restart: no implicit reset with a missing or reused grant',async t=>{
  const f=await fixture(t);await f.open(f.grant);await f.send(1);
  for(const grant of [{...f.grant,enabled:false},undefined,f.grant]){
    const p=await f.open(grant);assert.equal(p.readRows().length,2);
    assert.equal((await p.command('submit',question(2))).code,'FORBIDDEN');
  }
  assert.equal(f.requests.length,1);await f.open({...f.grant,epoch:2});await f.send(2);
  assert.deepEqual(f.wire()[1],['U2']);
});
check('revocation write fault cannot report success; retry persists the tombstone',async t=>{
  const f=await fixture(t);let fail=false;
  const factory=dir=>openHistory(dir,{...fs,rename:async(...args)=>{if(fail)throw Error('fixture-full');await fs.rename(...args)}});
  let p=await f.open(f.grant,f.port,factory);await f.send(1);fail=true;
  await assert.rejects(p.revokeContinuity(),/fixture-full/);assert.equal((await p.command('submit',question(2))).code,'FORBIDDEN');
  assert.equal(await p.drain(),false);assert(!p.closed);
  fail=false;assert(await p.revokeContinuity());const {replay}=await f.disk();assert(replay.revoked);assert.deepEqual(replay.runs,[]);
  p=await f.open(f.grant);assert.equal((await p.command('submit',question(2))).code,'FORBIDDEN');assert.equal(f.requests.length,1);
});
