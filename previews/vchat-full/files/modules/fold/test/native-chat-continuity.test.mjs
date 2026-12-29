import test from 'node:test';
import a from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openHistory} from '../runtime/history.mjs';
import {createSession} from '../runtime/session.mjs';
import {validCards} from '../runtime/tool-cards.mjs';
import {sandbox,scope} from './fixtures/helium.mjs';
import {frame,done,toolCall} from './fixtures/topic-loop.mjs';

import {existsSync} from 'node:fs';
const sharedReader = {skip:process.platform !== 'win32' || !existsSync(new URL('../../services/winHistory/build/Release/shared_history.node',import.meta.url))};
test('daily: true Windows readers keep previous snapshots, one committed answer survives cold reopen',sharedReader,async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'fold-reader-')),d=join(root,'topic');
  t.after(()=>fs.rm(root,{recursive:true,maxRetries:4}));
  const h=await openHistory(d,undefined,{daily:true}),path=join(d,'history.json');
  const first=await fs.open(path,'r'),id=randomUUID();
  try {
    await h.begin({user:'one',requestId:randomUUID(),revision:0},id);
    const pending=await fs.open(path,'r');
    try {
      await h.finish(id,1,'completed','answer');
      a.equal(JSON.parse(await first.readFile('utf8')).turns.length,0);
      a.equal(JSON.parse(await pending.readFile('utf8')).turns[0].status,'pending');
      const cold=await openHistory(d);
      a.deepEqual(cold.read().turns.map(x=>[x.runId,x.status,x.assistant]),[[id,'completed','answer']]);
    } finally { await pending.close(); }
  } finally { await first.close(); }
});

async function locked(t,mode) {
  const root=await fs.mkdtemp(join(tmpdir(),'fold-retry-')),d=join(root,'topic');
  t.after(()=>fs.rm(root,{recursive:true,maxRetries:4}));
  let tries=0,halt=false;const writes=[];const paths=new Set();
  const h=await openHistory(d,{...fs,
    async writeFile(file,...args){if(file.endsWith('.tmp'))writes.push(file);return fs.writeFile(file,...args);},
    async rename(tmp,file){
      paths.add(tmp);tries++;
      if(tries===1){
        if(mode==='target')await fs.appendFile(file,' ');
        if(mode==='temp')await fs.appendFile(tmp,' ');
        if(mode==='quit')halt=true;
      }
      if(tries<7) throw Object.assign(Error('locked'),{code:mode==='full'?'ENOSPC':tries%2?'EPERM':'EBUSY'});
      return fs.rename(tmp,file);
    }},{daily:true,stopAdmission:()=>halt});
  const start=()=>h.begin({user:'single',requestId:randomUUID(),revision:0},randomUUID());
  const file=join(d,'history.json');
  if(mode==='recover'){
    await start();a.equal(tries,7);a.equal(h.revision,1);a.equal(JSON.parse(await fs.readFile(file,'utf8')).turns.length,1);
  }else{
    await a.rejects(start(),e=>mode==='full'?e.code==='ENOSPC':e.message===(mode==='quit'?'CLOSED':'HISTORY_CHANGED'));
    a.equal(tries,1);a.equal(h.revision,0);const raw=await fs.readFile(file,'utf8');a.equal(JSON.parse(raw).turns.length,0);a.equal(raw.endsWith(' '),mode==='target');
  }
  a.deepEqual([...paths],writes);a.equal(writes.length,1);a.deepEqual(await fs.readdir(d),['history.json']);
}
for(const mode of ['recover','temp','target','quit','full'])test('daily history publication: '+mode,{skip:process.platform!=='win32'&&!['target','full'].includes(mode)},t=>locked(t,mode));

test('daily: the retry wait is outside the retract window, return is durable', {skip:process.platform!=='win32'}, async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'fold-retract-')),d=join(root,'topic');
  t.after(()=>fs.rm(root,{recursive:true,maxRetries:4}));
  let tries=0,starts=0;
  const h=await openHistory(d,{...fs,async rename(tmp,path){
    if(++tries<=6)throw Object.assign(Error('locked'),{code:'EBUSY'});
    await fs.rename(tmp,path);
  }},{daily:true});
  const session=createSession(h,()=>{},({signal})=>{starts++;return new Promise(resolve=>signal.addEventListener('abort',()=>resolve(''),{once:true}));});
  const message={requestId:randomUUID(),user:'retract once',revision:0};
  const [x,y]=await Promise.all([session.send(message),session.send(message)]);
  a.equal(x.runId,y.runId);a.equal(starts,1);
  // First six sleeps total 945ms. The ID was not available to Stop until publication.
  a((await session.stopNative(x.runId,600)).retracted);a(await session.close());
  const cold=await openHistory(d);a.equal(cold.read().turns.length,0);a.deepEqual(cold.mailbox().returned.map(e=>e.requestId),[message.requestId]);
});
test('daily: a pending turn must not suppress durable revocation or final save on contention',{skip:process.platform!=='win32'},async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'fold-revoke-')),d=join(root,'topic');
  t.after(()=>fs.rm(root,{recursive:true,maxRetries:4}));
  let closing=false,attempt=0;const id=randomUUID();
  const h=await openHistory(d,{...fs,async rename(tmp,path){
    if(closing && ++attempt%2===1)throw Object.assign(Error('locked'),{code:'EPERM'});
    await fs.rename(tmp,path);
  }},{daily:true,stopAdmission:()=>closing});
  await h.bindReplay({binding:'a'.repeat(64),epoch:1,revoked:false});
  await h.begin({user:'question',requestId:randomUUID(),revision:0},id);closing=true;
  await h.revokeReplay();await h.finish(id,1,'cancelled','');a.equal(attempt,4);
  const disk=JSON.parse(await fs.readFile(join(d,'history.json'),'utf8'));
  a.equal(disk.replay.revoked,true);a.deepEqual(disk.replay.runs,[]);a.equal(disk.turns[0].status,'cancelled');
});
const response=s=>new Response(s+done,{headers:{'content-type':'text/event-stream'}});
const call=(i,id,key)=>({...toolCall(i,id,'sample_lookup',{key}),thought_signature:'test-signature-'+id});
function batch(content,...tool_calls){return response('data: '+JSON.stringify({choices:[{index:0,delta:{role:'assistant',content,reasoning_content:'private-reason',tool_calls},finish_reason:'tool_calls'}]})+'\n\n');}
test('public progress once per batch, in order across restart, never replayed as answer',async t=>{
  const p=await sandbox(t,(_,n)=>n===1?batch('过程甲C7。',call(0,'a','reef'),call(1,'b','lunar')):
    n===2?batch('过程乙C7。',call(0,'c','spruce')):response(frame('final'+n,'stop')));
  const h=await p.create();a((await p.send('read')).success);a.equal(p.wire.length,3);
  const rows=await h.readRows(scope);const msg=rows[1];a.equal(msg.content,'final3');
  a.deepEqual(msg.assistantSegments.map(s=>s.content??s.tool_calls[0].id),['过程甲C7。','a','b','过程乙C7。','c','final3']);
  a.deepEqual(await h.inspectRows(scope),rows);a.deepEqual(await (await p.open()).readRows(scope),rows);
  a((await p.send('next')).success);a.deepEqual(p.wire[3].body.messages.slice(1).map(x=>x.content),['read','final3','next']);
  p.policy.epoch++;await p.open();a((await p.send('other')).success);a.deepEqual(p.wire[4].body.messages.slice(1).map(x=>x.content),['other']);
  await p.close();await p.verifyDisk('test-signature-','private-reason');
});
test('progress cannot persist markup or hidden blocks, or bypass strict card validation',async t=>{
  const raw='<think>not-public</think><script>test()</script>';
  const p=await sandbox(t,(_,n)=>n===1?batch(raw,call(0,'a','reef')):response(frame('done','stop')));
  const h=await p.create();await p.send('read');const rows=await h.readRows(scope);
  a.equal(rows[1].assistantSegments[0].content,'正在处理本批工具');await p.close();await p.verifyDisk('not-public','<script>','test-signature-','private-reason');
  const card={id:'a',name:'sample_lookup',key:'{"key":"reef"}',state:'ok',value:62};a(validCards([card]));
  for(const progress of [raw,123,null,' ','a'.repeat(241)])a(!validCards([{...card,progress}]));
  a(!validCards([{...card,progress:'检查中',extra:true}]));
});
