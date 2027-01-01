import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loopback,frame,done} from './fixtures/topic-loop.mjs';
import {createTopicModel} from '../model/topic-model.mjs';
import {createSession} from '../runtime/session.mjs';
import {openHistory} from '../runtime/history.mjs';

async function fixture(t) {
  let mode='ok', failSave=false;
  const {profile,requests}=await loopback(t,(res,n)=>{
    if(mode==='hold')return;
    res.end(mode==='error'?'data: not-json\n\n':frame('answer-'+n,'stop')+done);
  });
  const dir=await mkdtemp(join(tmpdir(),'fold-replay-'));
  await writeFile(join(dir,'history.json'),JSON.stringify({version:2,revision:0,turns:[]}));
  const model=createTopicModel(()=>{}), h=await openHistory(dir);
  model.activate(profile('echo'));
  const session=createSession({__proto__:h,finish(...args){
    if(failSave)throw Object.assign(Error('full'),{code:'ENOSPC'});
    return h.finish(...args);
  }},()=>{},model);
  t.after(async()=>{failSave=false;if(session.activeRunId)await session.retry(session.activeRunId);
    await session.close();model.revoke();await rm(dir,{recursive:true,maxRetries:4});});
  const wait=fn=>t.waitFor(fn,{timeout:6000,interval:5});
  async function send(user,extra={}) {
    const {runId}=await session.send({requestId:randomUUID(),user,revision:h.revision,...extra});
    assert(runId);return runId;
  }
  return {model,h,requests,session,wait,send,idle:()=>wait(()=>assert(!session.activeRunId)),
    mode(value){mode=value;},full(value){failSave=value;}};
}
const check=(label,fn)=>test('P1-1B '+label,{timeout:20000},fn);
check('withdrawn IDs do not accumulate; pending is not replayable',async t=>{
  const f=await fixture(t);f.mode('hold');const ids=[];
  for(let i=0;i<12;i++){
    const id=await f.send('撤回'+i);ids.push(id);
    await f.wait(()=>assert.equal(f.requests.length,i+1));
    const early=f.model.permitsReplay(id);
    assert((await f.session.stopNative(id,3000)).retracted);
    assert.equal(f.model.permitsReplay(id),false);assert.equal(early,false);
  }
  assert.equal(f.h.read().turns.length,0);assert(!ids.some(f.model.permitsReplay));
});
check('failed and background IDs never enter the replay set',async t=>{
  const f=await fixture(t);f.mode('error');const a=await f.send('broken');await f.idle();
  assert.equal(f.h.read().turns.at(-1).status,'failed');f.mode('ok');
  const b=await f.send('letter',{modelText:'synthetic invitation'});await f.idle();
  const c=await f.send('new');await f.idle();assert.deepEqual([a,b,c].map(f.model.permitsReplay),[false,false,true]);
  assert.deepEqual(f.requests.at(-1).messages.slice(1).map(m=>m.content),['new']);
});
check('no replay before save; storage-only retry admits the answer once',async t=>{
  const f=await fixture(t);f.full(true);const id=await f.send('question');
  await f.wait(()=>assert.equal(f.session.snapshot().live?.phase,'unsaved'));
  assert(!f.model.permitsReplay(id));f.full(false);assert(await f.session.retry(id));
  assert(f.model.permitsReplay(id));assert.equal(f.requests.length,1);
});
check('replacement retires superseded IDs only after commit, delete prunes the remainder',async t=>{
  const f=await fixture(t);const a=await f.send('one');await f.idle();const b=await f.send('two');await f.idle();
  f.full(true);const {runId:c}=await f.session.regenerate(a,f.h.revision);assert(c);
  await f.wait(()=>assert.equal(f.session.snapshot().live?.phase,'unsaved'));
  assert(f.model.permitsReplay(a)&&f.model.permitsReplay(b));f.full(false);assert(await f.session.retry(c));
  assert.deepEqual([a,b,c].map(f.model.permitsReplay),[false,false,true]);
  await f.session.revise(f.h.revision,[]);assert(!f.model.permitsReplay(c));
});
check('cancelled regeneration retains original committed eligibility',async t=>{
  const f=await fixture(t);const a=await f.send('keep');await f.idle();f.mode('hold');
  const {runId:b}=await f.session.regenerate(a,f.h.revision);await f.wait(()=>assert.equal(f.requests.length,2));
  assert(f.session.stop(b));await f.idle();assert.deepEqual([a,b].map(f.model.permitsReplay),[true,false]);
  f.mode('ok');await f.send('continue');await f.idle();assert.deepEqual(f.requests.at(-1).messages.slice(1).map(m=>m.content),['keep','answer-1','continue']);
});

check('regenerating the tail must preserve errors on preceding rows',async t=>{
  const f=await fixture(t);f.mode('error');await f.send('broken');await f.idle();
  f.mode('ok');const id=await f.send('working');await f.idle();
  const before=f.session.snapshot().turns[0];assert(before.failure);
  const next=await f.session.regenerate(id,f.h.revision);assert(next.runId);await f.idle();
  assert.deepEqual(f.session.snapshot().turns[0],before);
});
check('forget during an unsaved run cannot confer replay on storage retry',async t=>{
  const f=await fixture(t);f.full(true);const id=await f.send('old');
  await f.wait(()=>assert.equal(f.session.snapshot().live?.phase,'unsaved'));
  f.model.forget(f.model.identity);f.full(false);assert(await f.session.retry(id));
  assert(!f.model.permitsReplay(id));await f.send('next');await f.idle();
  assert.deepEqual(f.requests[1].messages.slice(1).map(m=>m.content),['next']);
});
