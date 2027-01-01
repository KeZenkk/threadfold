import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openRouter} from '../native/router.mjs';
import {loopback,frame,done} from './fixtures/topic-loop.mjs';
const spec=(name,f)=>test('S8 '+name,{timeout:11000},f);
const topic=(ownerId,topicId='default')=>({ownerType:'agent',ownerId,topicId});
const scope=t=>({itemType:t.ownerType,itemId:t.ownerId,topicId:t.topicId});
const main=topic('_Agent_River_772'),other=topic('_Agent_Sky_883'),third=topic(main.ownerId,'topic_3984');
const legacy=topic('PriorAgent');
const submit=(t,text,id='msg_shared')=>({topic:t,trigger:'reply',message:{id,name:'Synthetic',role:'user',content:text,attachments:[],timestamp:1}});
const until=(t,f)=>t.waitFor(f,{interval:8,timeout:4200});
async function prepare(t,hold=false) {
  const root=await fs.mkdtemp(join(tmpdir(),'pjomr-s8-'));
  const waiting=new Map();
  const {requests,profile}=await loopback(t,(res,n)=>{
    if(!hold)return res.end(frame('A'+n,'stop')+done);
    res.write(frame('part'+n,null));waiting.set(n,res);
  });
  const wc={mainFrame:{url:'file:///synthetic/main.html'},isDestroyed:()=>false,getURL:()=>wc.mainFrame.url};
  const event={sender:wc,senderFrame:wc.mainFrame};
  let router,legacyCalls=0,initialCount=0;
  const options={root,port:Number(new URL(profile('fixture').config.baseUrl).port),url:wc.getURL(),getWindow:()=>({webContents:wc}),
    initial:async()=>{initialCount++;return [legacy]},continuity:{serviceId:randomUUID(),enabled:true,epoch:1}};
  const open=async()=>{if(router){assert(await router.drain());router=null;}router=await openRouter(options);return router};
  t.after(async()=>{if(router)await router.drain();await fs.rm(root,{recursive:true,force:true,maxRetries:4})});
  const original=()=>{legacyCalls++;return {success:true,original:true}};
  const route=(cmd,body,e=event)=>router.route(e,cmd,body,original);
  const send=(a,v,i)=>route('submit',submit(a,v,i));
  const rows=a=>router.readRows(scope(a));
  const idle=()=>until(t,()=>assert(!router.active));
  const h=await open();assert.equal(h.size,0);
  await Promise.all([main,other,third].map(a=>h.enroll(a.ownerId,a.topicId)));
  return {root,h,open,event,send,route,rows,idle,requests,waiting,get legacy(){return legacyCalls},get initial(){return initialCount}};
}
spec('same topic and message IDs, different owners; one client per scope; restart preserves route and context',async t=>{
  const x=await prepare(t);const {h}=x;
  assert.equal(h.classify(legacy),'original');assert((await x.send(legacy,'old')).original);
  const acks=await Promise.all([x.send(main,'one'),x.send(main,'one'),x.send(other,'two'),x.send(third,'three')]);
  assert(acks.every(a=>a.success));assert.equal(acks[0].id,acks[1].id);assert.equal(new Set(acks.map(a=>a.id)).size,3);
  await x.idle();assert.equal(h.size,3);assert.equal(x.requests.length,3);
  const before=[];
  for(const [a,text] of [[main,'one'],[other,'two'],[third,'three']]){
    const rows=await x.rows(a);assert.equal(rows[0].content,text);assert.equal(rows[1].agentId,a.ownerId);assert.equal(rows[1].topicId,a.topicId);before.push(rows);
  }
  assert.equal(new Set(before.map(a=>a[1].id)).size,3);
  await assert.rejects(h.replaceRows(before[0],[],scope(other)),{code:'HISTORY_CONFLICT'});
  const change=structuredClone(before[0]);change[1].content='edited';await h.replaceRows(before[0],change,scope(main));
  const again=await x.open();assert.equal(x.initial,1);assert.equal(again.size,0);
  assert.deepEqual(await x.rows(main),change);assert.deepEqual(await x.rows(other),before[1]);assert.deepEqual(await x.rows(third),before[2]);
  assert.equal(x.requests.length,3);assert((await x.send(main,'next','msg_next')).success);await x.idle();
  assert.deepEqual(x.requests[3].messages.slice(1).map(m=>m.content),['one','edited','next']);assert.equal(x.legacy,1);
});
spec('unregistered owner, aliases, group and untrusted frames cannot open or fall back',async t=>{
  const x=await prepare(t);const {h,event}=x;
  for(const invalid of [topic('fake'),topic(main.ownerId,'not-here'),topic(main.ownerId,'DEFAULT'),topic(main.ownerId,'default.'),topic('../test'),{...main,ownerType:'group'}]){
    assert.equal(h.classify(invalid),'denied');assert(!(await x.send(invalid,'no')).success);assert(!(await h.view(event,undefined,0,invalid)).success);
  }
  const child={...event,senderFrame:{url:event.senderFrame.url}};
  for(const a of [legacy,main])assert(!(await x.route('submit',submit(a,'bad'),child)).success);
  await assert.rejects(h.enroll(main.ownerId,'DEFAULT'),/INVALID_ROUTE/);await assert.rejects(h.enroll('../','x'),/INVALID_ROUTE/);
  assert.equal(h.size,0);assert.equal(x.legacy,0);assert.equal(x.requests.length,0);
});
spec('parallel live runs: cursor, stop target, queue return and busy state scoped to owner',async t=>{
  const x=await prepare(t,true);const {h,event}=x;
  await x.send(main,'first');await until(t,()=>assert(x.waiting.has(1)));
  await x.send(other,'second');await until(t,()=>assert(x.waiting.has(2)));
  assert(h.isBusy(scope(main))&&h.isBusy(scope(other))&&!h.isBusy(scope(third)));
  const id=h.activity().find(a=>a.topic.ownerId===main.ownerId).id;
  const v=await h.view(event,undefined,0,main);
  assert(!(await h.view(event,v.pilot,0,other)).success);
  const f=(await h.view(event,v.pilot,0,main)).frame;assert.equal(f.activity.length,2);assert.equal(f.turns[0].topic.ownerId,main.ownerId);
  assert((await x.route('stop',{topic:other,reply:id,retractWithinMs:0})).stale);
  assert((await x.send(main,'queued','msg_queued')).queued);
  assert((await x.route('stop',{topic:main,reply:id,retractWithinMs:0})).success);
  const back=await x.route('waiting',{topic:main});assert.equal(back.waiting.length,1);assert.equal(back.waiting[0].message.content,'queued');
  assert.deepEqual((await x.route('waiting',{topic:other})).waiting,[]);
  assert(h.isReplying(other.ownerId));assert(!h.isReplying(main.ownerId));
  x.waiting.get(2).end(frame('-ok','stop')+done);await x.idle();
  assert.equal((await x.rows(other))[1].content,'part2-ok');assert.equal(x.requests.length,2);assert.equal(x.legacy,0);
});
spec('background completion refreshes activity without publishing another topic’s text',async t=>{
  const x=await prepare(t,true);const {h,event}=x;
  await x.send(main,'hidden-text');await until(t,()=>assert(x.waiting.has(1)));
  const cursor=(await h.view(event,undefined,0,third)).pilot;
  const first=await h.view(event,cursor,0,third);assert.equal(first.frame.activity.length,1);
  const pending=h.view(event,cursor,1,third);x.waiting.get(1).end(frame('private-answer','stop')+done);
  const terminal=await pending;assert.deepEqual(terminal.frame.activity,[]);
  assert.doesNotMatch(JSON.stringify([first,terminal]),/hidden-text|private-answer|part1/);
  assert.equal(x.requests.length,1);
});
spec('revoking one grant does not affect the other owner or the second topic',async t=>{
  const x=await prepare(t);await x.send(main,'first');await x.idle();await x.send(other,'second');await x.idle();
  await x.h.revokeContinuity(main);await x.open();
  assert.equal((await x.send(main,'no','msg_2')).code,'FORBIDDEN');
  assert((await x.send(other,'yes','msg_2')).success);await x.idle();
  assert.deepEqual(x.requests[2].messages.slice(1).map(m=>m.content),['second','A2','yes']);
  assert((await x.send(third,'extra')).success);await x.idle();assert.equal(x.legacy,0);
});
spec('original scope cannot be claimed and losing catalog never reclassifies a new scope',async t=>{
  const x=await prepare(t);
  await assert.rejects(x.h.enroll(legacy.ownerId,legacy.topicId),/INVALID_ROUTE/);
  await x.h.drain();await fs.rename(join(x.root,'routes.json'),join(x.root,'catalog-hold'));
  await assert.rejects(x.open(),/LOST_CATALOG/);assert.equal(x.initial,1);assert.equal(x.legacy,0);
});
spec('swapped binding: reject instead of reading the other history or dispatching via legacy',async t=>{
  const x=await prepare(t);await x.rows(main);await x.rows(other);await x.h.drain();
  const dirs=(await fs.readdir(x.root)).filter(d=>d.startsWith('scope-')).map(d=>join(x.root,d));
  const hold=join(x.root,'holding');await fs.rename(dirs[0],hold);await fs.rename(dirs[1],dirs[0]);await fs.rename(hold,dirs[1]);
  await x.open();await assert.rejects(x.rows(main),/INVALID_OWNER/);await assert.rejects(x.send(other,'never'),/INVALID_OWNER/);
  assert.equal(x.requests.length,0);assert.equal(x.legacy,0);
});
spec('lost storage of a bound topic never provisions an empty substitute or invokes legacy',async t=>{
  const x=await prepare(t);await x.rows(main);await x.h.drain();
  const dir=(await fs.readdir(x.root)).find(s=>s.startsWith('scope-'));
  await fs.rename(join(x.root,dir),join(x.root,'quarantine'));await assert.rejects(x.open(),/LOST_SCOPE/);
  assert.equal(x.legacy,0);assert.equal(x.requests.length,0);
});
