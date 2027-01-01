import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { topic, classify } from '../native/owner.mjs';
import { openPilotPort } from '../native/session-port.mjs';
import { createView } from '../native/project-view.mjs';
import { openHistory } from '../runtime/history.mjs';
import { loopback, frame, done } from './fixtures/topic-loop.mjs';

const body = (id='msg_first', content='alpha') => ({ topic, trigger:'reply', message:{ role:'user', name:'U', id, timestamp:12345, content, attachments:[] } });
async function setup(t, reply = res => res.end(frame('OK','stop') + done), options) {
  const root = await mkdtemp(join(tmpdir(),'fold-pilot-'));
  t.after(() => rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100}));
  const { requests, profile } = await loopback(t, reply);
  const port = Number(new URL(profile('synthetic').config.baseUrl).port);
  const open = () => openPilotPort(root,port,options);
  return { root, open, p:await open(), requests };
}
const wait = (t, fn) => t.waitFor(fn,{timeout:3500,interval:10});

test('pilot denies ambiguous identities and non-text, never silently queues', async t => {
  const { open,p,requests } = await setup(t);
  assert.equal(classify({...topic,topicId:'a-one'}),'original');
  await assert.rejects(open(),{code:'EEXIST'});
  for (const input of [{...body(),topic:{...topic,ownerId:'B'}},{...body(),trigger:'regenerate'},
    {...body(),message:{...body().message,attachments:[{}]}},{...body(),raw:true}]) {
    assert.equal((await p.command('submit',input)).success,false);
  }
  assert.equal(requests.length,0);
  assert(await p.drain());
});

test('pilot one send survives concurrent ACK replay, restart and changed content', async t => {
  const { p,requests,open,root } = await setup(t);
  const [a,b] = await Promise.all([p.command('submit',body()),p.command('submit',body())]);
  assert(a.success && b.replayed && a.id === b.id);
  await wait(t,()=>assert.equal(p.active,undefined));
  const rows = p.readRows();
  assert.deepEqual(rows.map(m=>m.content),['alpha','OK']);
  assert(await p.drain());
  const p2 = await open();
  assert.deepEqual(p2.readRows(),rows);
  assert((await p2.command('submit',body())).replayed);
  assert.equal((await p2.command('submit',body('msg_first','other'))).code,'CONFLICT');
  assert.equal(requests.length,1);
  assert((await p2.command('submit',body('msg_two'))).success);
  await wait(t,()=>assert.equal(p2.active,undefined));
  assert.equal(requests.length,2);
  assert(await p2.drain());
  const index = JSON.parse(await readFile(join(root,'pilot.json')));
  index.topic.ownerId = 'B';
  await writeFile(join(root,'pilot.json'), JSON.stringify(index));
  await assert.rejects(open(),/INVALID_OWNER/);
});

test('pilot stops only matching run; late answer never enters history',async t=>{
  let response;
  const {p,requests}=await setup(t,res=>{response=res;res.write(frame('part',null));});
  const key=p.subscribe();
  assert((await p.pull(key,0)).reset);
  assert((await p.command('submit',body())).success);
  let text='', ack=1;
  while (text!=='part' && ack<5) {
    const next=await p.pull(key,ack++);
    text+=next.turns[0].append?.[0].text??'';
  }
  assert.equal(text,'part');
  assert.equal((await p.command('submit',body('msg_other'))).queued,true);
  assert.equal((await p.pull(key,ack++)).queues[0].queue[0].messageId,'msg_other');
  const stop=reply=>p.command('stop',{topic,reply,retractWithinMs:0});
  assert((await stop('old')).stale);
  assert(!(await stop(p.active)).stale);
  response.end(frame('late','stop')+done);
  await wait(t,()=>assert.equal(p.active,undefined));
  assert.equal((await p.pull(key,ack)).turns[0].phase,'cancelled');
  assert.equal(p.readRows().length,2);
  assert.equal(p.readRows()[1].content,'part');
  assert.equal(p.readRows()[1].finishReason,'cancelled');
  assert.equal(requests.length,1);
  assert(await p.drain());
});

test('pilot failed commit blocks exit; explicit save retry does not dispatch',async t=>{
  let attempts=0;
  const {p,requests}=await setup(t,undefined,{historyFactory:async dir=>{
    const h=await openHistory(dir);
    return new Proxy(h,{get:(o,k)=>k==='finish'?async(...args)=>{
      if(!attempts++)throw Error('disk');return h.finish(...args);
    }:o[k]});
  }});
  assert((await p.command('submit',body())).success);
  await wait(t,()=>assert.equal(attempts,1));
  assert.equal((await p.pull(p.subscribe(),0)).unsaved,true);
  assert.equal(await p.drain(),false);
  assert.equal((await p.command('submit',body('msg_after'))).code,'UNSAVED');
  assert(await p.retrySave(p.active));
  assert.equal(p.readRows()[1].content,'OK');
  assert.equal(requests.length,1);
  assert(await p.drain());
});

test('pilot cursor handles coalesced completion, replacement and stale subscriptions',async()=>{
  const item={id:'msg_x',timestamp:1,at:1};
  const t={runId:'run',requestId:'req',user:'U'};
  let state={revision:0,turns:[],live:null};
  const v=createView(()=>state,()=>item);
  const key=v.subscribe();await v.pull(key,0);
  const pending=v.pull(key,1);
  state={revision:2,turns:[{...t,status:'completed',assistant:'OK'}],live:null};v.dirty();
  const fast=await pending;
  assert.equal(fast.turns[0].id,fast.changes.at(-1).upsert.id);
  assert.equal(fast.turns[0].phase,'completed');
  const late=v.pull(key,2);const next=v.subscribe();await assert.rejects(late,/STALE_VIEW/);
  state={revision:3,turns:[{...t,status:'pending'}],live:{runId:'run',text:'abc'}};
  assert.equal((await v.pull(next,0)).turns[0].append[0].text,'abc');
  state.live.text='xyz';v.dirty();assert((await v.pull(next,1)).reset);
  await assert.rejects(v.pull(next,1),/STALE_VIEW/);
});


test('pilot host rejects child frames, separates control and distinguishes drain from loss',async t=>{
  const {openNativeHost}=await import('../native/host.mjs');
  const root=await mkdtemp(join(tmpdir(),'fold-host-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100}));
  const url='file:///synthetic/main.html';
  const wc={mainFrame:{url},isDestroyed:()=>false,getURL:()=>url};
  const event={sender:wc,senderFrame:wc.mainFrame};
  const h=await openNativeHost({root,port:23456,url,getWindow:()=>({webContents:wc})});
  let legacy=0;
  const original=()=>++legacy;
  const child={...event,senderFrame:{url}};
  assert.equal((await h.route(child,'submit',body(),original)).success,false);
  assert.equal((await h.view(child)).success,false);
  assert.equal((await h.route(event,'history',body(),original)).success,false);
  assert.throws(()=>h.owned({itemId:topic.ownerId,itemType:'agent',topicId:'A-TWO.'}),/DENIED/);
  assert.equal(legacy,0);
  await h.route(event,'submit',{...body(),topic:{...topic,topicId:'a-one'}},original);
  assert.equal(legacy,1);
  const key=(await h.view(event)).pilot;
  assert((await h.view(event,key,0)).frame.reset);
  assert.equal((await h.view(event,key,0)).success,false);
  const last=h.view(event,key,1);
  assert(await h.drain());
  assert.deepEqual(await last,{success:true,closed:true});
});

test('pilot refuses to recreate a lost history on existing binding',async t=>{
  const {p,open,root}=await setup(t);
  assert(await p.drain());
  const {scope}=JSON.parse(await readFile(join(root,'pilot.json')));
  await rm(join(root,'topic-'+scope.replace(':','-')),{recursive:true});
  await assert.rejects(open(),{code:'ENOENT'});
});
