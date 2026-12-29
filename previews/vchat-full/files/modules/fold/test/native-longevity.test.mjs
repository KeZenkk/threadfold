import test from 'node:test';
import a from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID as uuid} from 'node:crypto';
import {openHistory,parseHistory} from '../runtime/history.mjs';
import {deployment,deploymentTopic as topic} from './fixtures/topic-loop.mjs';
import {createCommittedHistory} from '../../services/committedHistory.js';
const check=(label,fn)=>test('P1-1 '+label,{timeout:60000},fn);
const scope=t=>({itemType:'agent',itemId:t.ownerId,topicId:t.topicId});
const row=(i)=>({requestId:uuid(),runId:uuid(),user:'q'+i,assistant:'result-'+i+'x'.repeat(1200),status:'completed'});
async function seed(t,n=256,io=fs){
  const root=await fs.mkdtemp(join(tmpdir(),'fold-block-'));
  t.after(()=>fs.rm(root,{recursive:true,maxRetries:5}));
  const file=join(root,'history.json'),turns=Array.from({length:n},(_,i)=>row(i));
  const raw=JSON.stringify({version:2,revision:n*2,turns});
  await fs.writeFile(file,raw);
  const h=await openHistory(root,io,{compact:true});
  const start=async()=>{const run=uuid();await h.begin({requestId:uuid(),revision:h.revision,user:'晚安'},run);return run};
  return {h,raw,root,file,turns,start,read:()=>fs.readFile(file,'utf8')};
}
check('two sealed pages plus tail, cold interrupt and next terminal commit',async t=>{
  const s=await seed(t);await s.start();const raw=await s.read();a.equal(JSON.parse(raw).pages.length,2);a(raw.length<s.raw.length/2);
  const reopened=await openHistory(s.root,fs,{compact:true});a.equal(reopened.read().turns.at(-1).status,'interrupted');
  a.deepEqual(reopened.read().turns.slice(0,-1),s.turns);
  const run=uuid();await reopened.begin({requestId:uuid(),revision:reopened.revision,user:'next'},run);
  await reopened.finish(run,reopened.revision,'completed','好');a.deepEqual((await openHistory(s.root)).read(),reopened.read());
});
check('edit sealed prefix, cached pages cannot undo edits or deleted messages',async t=>{
  const s=await seed(t);const id=await s.start();await s.h.finish(id,s.h.revision,'completed','first');
  const {turns,revision}=s.h.read();turns[1].assistant='edited';turns.splice(2,1);
  await s.h.revise(revision,turns);turns[1].assistant='not committed';
  const cold=(await openHistory(s.root)).read();a.equal(cold.turns[1].assistant,'edited');a.equal(cold.turns[2].user,'q3');a.deepEqual(cold,s.h.read());
});
check('closed pages reject reordered, missing, corrupt and format-downgraded envelopes',async t=>{
  const s=await seed(t);await s.start();const raw=await s.read();
  for(const damage of [d=>d.pages.reverse(),d=>d.pages.pop(),d=>{d.pages[0]+='x'},d=>{d.version=2}]){
    const doc=JSON.parse(raw);damage(doc);a.throws(()=>parseHistory(JSON.stringify(doc)),/INVALID_HISTORY/);
  }
});
check('retry saving after ENOSPC only publishes on success',async t=>{
  let fault=false;const s=await seed(t,256,{...fs,async rename(...args){if(fault)throw Object.assign(Error('full'),{code:'ENOSPC'});await fs.rename(...args)}});
  const run=await s.start(),old=await s.read(),save=()=>s.h.finish(run,s.h.revision,'completed','end');fault=true;
  await a.rejects(save(),{code:'ENOSPC'});a.equal(await s.read(),old);fault=false;await save();a.equal(parseHistory(await s.read()).turns.at(-1).assistant,'end');
});
check('concurrent file replacement cannot be overwritten',async t=>{
  const s=await seed(t);const id=await s.start();const old=await s.read()+' ';await fs.writeFile(s.file,old);
  await a.rejects(s.h.finish(id,s.h.revision,'completed','no'),/HISTORY_CHANGED/);a.equal(await s.read(),old);
});
check('short and legacy histories remain plain',async t=>{const s=await seed(t,12);await s.start();a.equal(JSON.parse(await s.read()).version,2)});
async function fill(p,h,count){const all=[];for(let i=0;i<count;i++){
  const next={...topic,topicId:'extra'+i};await h.reserveCreation('Cedar',next.topicId,i+5);
  p.agent.topics.push({id:next.topicId,createdAt:i+5});await p.write(p.agentPath,p.agent);await h.enroll('Cedar',next.topicId);all.push(next);
}return all;}
check('hot churn and concurrent re-entry do not duplicate or lose a round',async t=>{
  const p=await deployment(t),h=await p.create();a((await p.send('hello')).success);const first=await h.readRows(scope(topic));
  const others=await fill(p,h,20);await Promise.all(others.map(x=>h.readRows(scope(x))));
  await t.waitFor(()=>a(h.size<=8));await Promise.all(Array.from({length:7},async()=>a.deepEqual(await h.readRows(scope(topic)),first)));
  a((await p.send('again')).success);a.equal(p.requests.length,2);a.deepEqual(p.requests[1].body.messages.slice(1).map(m=>m.content),['hello','ok','again']);
});
check('running and queued messages survive eviction pressure and switch back',async t=>{
  const p=await deployment(t),h=await p.create(),others=await fill(p,h,12),release=p.block();
  const submit=content=>h.route(p.event,'submit',{topic,trigger:'reply',message:{id:'msg_'+uuid(),name:'Local',content,attachments:[],role:'user',timestamp:Date.now()}},()=>a.fail());
  try{a((await submit('running')).success);a((await submit('second')).queued);for(const x of others)await h.readRows(scope(x));a(h.isBusy(scope(topic)));}finally{release()}
  await t.waitFor(()=>a.equal(p.requests.length,2));await t.waitFor(()=>a(!h.active));a.deepEqual((await h.readRows(scope(topic))).map(m=>m.content),['running','ok','second','ok']);
});
check('parallel identical version probes share cold work, corrupt source rejects after cache hit',async t=>{
  const p=await deployment(t),h=await p.create();await p.send('source');const api=createCommittedHistory(h,p.root),q={topic,count:1,id:'0'};
  const {digest:known}=JSON.parse(await api.committedBatches(q));const inspect=h.inspectRows;let reads=0;h.inspectRows=(...args)=>{reads++;return inspect(...args)};
  const batch=await Promise.all(Array.from({length:12},(_,i)=>api.committedBatches({...q,known,id:String(i)})));
  a.equal(reads,1);batch.forEach((s,i)=>a.deepEqual(JSON.parse(s),{id:String(i),digest:known}));
  const dir=join(p.root,'fold-routes'),base=join(dir,(await fs.readdir(dir)).find(x=>x.startsWith('scope-'))),file=join(base,(await fs.readdir(base)).find(x=>x.startsWith('topic-')),'history.json');
  const raw=await fs.readFile(file);try{await fs.writeFile(file,Buffer.alloc(raw.length,32));await a.rejects(api.committedBatches({...q,known}));}finally{await fs.writeFile(file,raw)}
  await p.send('change');const out=JSON.parse(await api.committedBatches({...q,known}));a.notEqual(out.digest,known);a.equal(out.rows.length,4);
});
check('product 150 rounds, cold reload + 151st POST carries preceding pair',async t=>{
  const p=await deployment(t);let host=await p.create();for(let i=0;i<=150;i++){
    if(i===150)host=await p.open();const body='question '+i+': '+(i<65?'中文对话'.repeat(92):'x'.repeat(990));
    const s=await p.send(body);a(s.success);const m=p.requests.at(-1).body.messages;
    a.equal(m.at(-1).content,body);
    a(!m.some(row=>row.content?.includes('�')));
    if(i)a(m.at(-3).content.startsWith('question '+(i-1)+':'));a(m.at(-1).content.startsWith('question '+i+':'));
  }
  a.equal(p.requests.length,151);
  const base=join(p.root,'fold-routes');const root=join(base,(await fs.readdir(base)).find(x=>x.startsWith('scope-')));
  const file=join(root,(await fs.readdir(root)).find(x=>x.startsWith('topic-')),'history.json');
  a.equal(JSON.parse(await fs.readFile(file,'utf8')).version,3);
  const rows=await host.inspectRows(scope(topic));a.equal(rows.length,302);a.deepEqual(await host.readRows(scope(topic)),rows);
});
