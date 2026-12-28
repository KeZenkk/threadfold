import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {openNativeHost} from '../native/host.mjs';
import drafts from '../../services/composerDraftStore.js';

test('S4 Windows rename: retry transient EPERM, never overwrite an external revision', async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'pjomr-cas-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:4}));
  const dir=join(root,'topic'),path=join(dir,'history.json');let n=0, conflict=false;
  const io={...fs,rename:async(...args)=>{
    n++;
    if(conflict)await fs.writeFile(path,'external');
    if(conflict||n===1)throw Object.assign(Error('locked'),{code:'EPERM'});
    return fs.rename(...args);
  }};
  const h=await openHistory(dir,io);
  const begin=()=>h.begin({revision:0,user:'U',requestId:randomUUID()},randomUUID());
  if(process.platform!=='win32')await assert.rejects(begin(),{code:'EPERM'});
  await begin();assert.equal(n,2);assert.equal(h.revision,1);
  conflict=true;await assert.rejects(h.finish(h.read().turns[0].runId,1,'completed','A'),/HISTORY_CHANGED/);
  assert.equal(n,3);assert.equal(await fs.readFile(path,'utf8'),'external');
  let tries=0;
  const blocked=await openHistory(join(root,'locked'),{...fs,rename:async()=>{
    tries++;throw Object.assign(Error('busy'),{code:'EBUSY'});
  }});
  await assert.rejects(blocked.revise(0,[]),{code:'EBUSY'});
  assert.equal(tries,process.platform==='win32'?5:1);assert.equal(blocked.revision,0);
});
import {openPilotPort} from '../native/session-port.mjs';
import {topic} from '../native/owner.mjs';
import {openHistory} from '../runtime/history.mjs';
import {loopback,frame,done} from './fixtures/topic-loop.mjs';

const submit = n => ({topic, trigger:'reply',message:{id:'msg_q'+n,name:'tester',role:'user',content:'q'+n,timestamp:1,attachments:[]}});
const until = (t,f) => t.waitFor(f,{interval:8,timeout:4000});
const check = (name, f) => test('S4 '+name,{timeout:9000},f);
async function setup(t, options) {
  const dir=await fs.mkdtemp(join(tmpdir(),'pjomr-q-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  const held=[];
  const {requests,profile}=await loopback(t,(res,i)=>{held[i]=res;res.write(frame('part'+i,null))});
  const open=()=>openPilotPort(dir,Number(new URL(profile('test').config.baseUrl).port),options);
  const p=await open();
  const send=n=>p.command('submit',submit(n));
  const stop=(ms,reply=p.active)=>p.command('stop',{topic,reply,retractWithinMs:ms});
  const end=n=>held[n].end(frame('-ok','stop')+done);
  const pending=async (s=p)=>(await s.command('waiting',{topic})).waiting;
  const live=async (n,s=p)=>{
    const key=s.subscribe(); let ack=0;
    for(;;){const f=await s.pull(key,ack++);if(f?.turns.some(x=>x.append?.some(a=>a.text==='part'+n)))return {key,ack};}
  };
  assert((await send(1)).success);await live(1);
  return {p,send,stop,end,requests,open,pending,live,held};
}
check('early stop retracts question and queued entries once; durable across reopen until signed',async t=>{
  const {p,send,stop,requests,open,pending}=await setup(t);
  const [a,b,c]=await Promise.all([send(2),send(2),send(3)]);
  assert(a.queued&&b.replayed&&b.queued&&a.id===b.id&&c.queued);
  assert.equal((await send(1)).replayed,true);
  const old=p.active;
  assert.equal((await stop(3000)).retracted,true);
  assert((await stop(3000,old)).stale);assert.deepEqual(p.readRows(),[]);
  const back=await pending();assert.deepEqual(back.map(x=>[x.state,x.message.content]),['q1','q2','q3'].map(x=>['returned',x]));
  assert.equal((await send(2)).success,false);
  assert(await p.drain());const s=await open();assert.deepEqual(await pending(s),back);
  const ids=back.map(x=>x.id);
  for(let i=0;i<2;i++)assert((await s.command('confirm-returned',{topic,ids})).success);
  assert(await s.drain());const r=await open();assert.deepEqual(await pending(r),[]);assert.equal(requests.length,1);await r.drain();
});
check('lost acknowledgement after durable draft: identical text, only unsigned ID is restored',async t=>{
  const dir=await fs.mkdtemp(join(tmpdir(),'pjomr-ack-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  const url='file:///synthetic/main.html',wc={mainFrame:{url},getURL:()=>url,isDestroyed:()=>false};
  const event={sender:wc,senderFrame:wc.mainFrame};
  const {requests,profile}=await loopback(t,res=>res.write(frame('draft',null)));
  const open=async()=>{
    const store=drafts.createComposerDraftStore({appDataRoot:dir});
    const h=await openNativeHost({root:join(dir,'fold'),getWindow:()=>({webContents:wc}),url,composerDraftStore:store,
      port:Number(new URL(profile('fixture').config.baseUrl).port)});
    const saved=store.takePersisted();return {store,h,saved};
  };
  const {store,h}=await open();const cmd=(key,body)=>h.route(event,key,{topic,...body});
  await cmd('submit',submit(1));await until(t,()=>assert.equal(requests.length,1));
  const same=submit(2);same.message.content='q1';await cmd('submit',same);
  assert((await cmd('stop',{reply:h.active,retractWithinMs:3000})).retracted);
  const [a,b]=(await cmd('waiting',{})).waiting;assert(a&&b);
  assert(!(await cmd('confirm-returned',{ids:[a.id]})).success);
  assert(await h.verifyDraft(event,{topic,ids:[a.id]}));
  const key='agent:SequenceAgentA:a-two';await store.save({[key]:{text:'q1',attachments:[]}},[a.id]);
  assert(await h.drain());const next=await open();assert.equal(next.saved.drafts[key].text,'q1');
  const v=await next.h.view(event);const first=await next.h.view(event,v.pilot,0);
  assert.deepEqual(first.frame.queues[0].returned.map(e=>e.id),[b.id]);
  assert.deepEqual((await next.h.route(event,'waiting',{topic})).waiting.map(e=>e.id),[b.id]);
  assert.equal(requests.length,1);assert(await next.h.drain());
});
check('FIFO, targeted withdrawal, no parallel dispatch, no replay after a stale stop',async t=>{
  const {p,send,stop,requests,pending,end,live}=await setup(t);const first=p.active;
  const q=await send(2);await send(3);await send(4);assert.equal(requests.length,1);
  assert((await p.command('withdraw',{topic,id:q.id})).success);
  assert.equal((await p.command('withdraw',{topic,id:q.id})).code,'STALE_ENTRY');
  assert.deepEqual((await pending()).map(e=>e.message.content),['q3','q4','q2']);
  end(1);await until(t,()=>assert.equal(requests.length,2));await live(2);
  assert((await stop(3000,first)).stale);assert.equal(requests.length,2);end(2);
  await until(t,()=>assert.equal(requests.length,3));await live(3);end(3);await until(t,()=>assert(!p.active));
  assert.deepEqual(requests.map(x=>x.messages.at(-1).content),['q1','q3','q4']);
  assert.deepEqual(p.readRows().map(x=>x.content),['q1','part1-ok','q3','part2-ok','q4','part3-ok']);
  assert.deepEqual((await pending()).map(e=>e.message.content),['q2']);await p.drain();
});
check('expired stop preserves partial, returns queue, no late content, partial excluded from subsequent model request',async t=>{
  const {p,send,stop,requests,pending,end,live,open}=await setup(t);await send(2);
  assert.equal((await stop(30001)).success,false);assert.equal((await stop(1)).retracted,false);end(1);
  const rows=p.readRows();assert.equal(rows[1].finishReason,'cancelled');assert.equal(rows[1].content,'part1');
  assert.deepEqual((await pending()).map(e=>e.message.content),['q2']);
  await send(3);await live(2);assert(!JSON.stringify(requests[1]).includes('part1'));end(2);await until(t,()=>assert(!p.active));
  await p.drain();const r=await open();assert.deepEqual(r.readRows().slice(0,2),rows);await r.drain();
});
check('unattended restart cannot automatically run queued text; explicit resume required',async t=>{
  const {p,send,open,requests,pending,live,end}=await setup(t);await send(2);await p.drain();const r=await open();
  const f=await r.pull(r.subscribe(),0);assert(f.queues[0].paused);assert.equal(requests.length,1);
  assert.equal((await pending(r))[0].state,'queued');assert((await r.command('resume',{topic})).success);
  await live(2,r);assert.equal(requests[1].messages.at(-1).content,'q2');end(2);await until(t,()=>assert(!r.active));
  assert.deepEqual(await pending(r),[]);await r.drain();
});
check('failed return receipt cannot remove a draft; failed stop commit retries without re-sending',async t=>{
  let fault=false;
  const {p,stop,requests,pending,send}=await setup(t,{historyFactory:dir=>openHistory(dir,{...fs,rename:async(...a)=>{
    if(fault)throw Object.assign(Error('full'),{code:'ENOSPC'});return fs.rename(...a);
  }})});
  await send(2);fault=true;assert.equal((await stop(3000)).code,'UNSAVED');assert.equal((await pending())[0].state,'queued');
  fault=false;assert(await p.retrySave(p.active));const ids=(await pending()).map(e=>e.id);assert.equal(ids.length,2);
  fault=true;assert.equal((await p.command('confirm-returned',{topic,ids})).code,'FULL');assert.equal((await pending()).length,2);
  fault=false;assert((await p.command('confirm-returned',{topic,ids})).success);assert.equal(requests.length,1);await p.drain();
});
