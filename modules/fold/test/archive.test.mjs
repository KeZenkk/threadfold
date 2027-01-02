import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {archiveStore,openJournal} from '../runtime/archive.mjs';

test('checkpoint sources page independently',async()=>{
  for(const n of [59,1000]){
    const history=Array.from({length:n},()=>({...done,runId:randomUUID()}));
    const cp={id:randomUUID(),coveredRuns:history.map(t=>t.runId),summary:text};
    const {reader}=openJournal(null,null,[...history,turn()],[cp]);
    const ids=[];let sourceOffset=0;
    do{
      const raw=await reader.read({action:'read',blockId:'cp:'+cp.id,sourceOffset},new AbortController().signal);
      assert.ok(raw.length<=5200);const p=JSON.parse(raw);assert.ok(p.nextOffset>0);
      ids.push(...p.sources);assert.ok(p.nextSourceOffset===null||p.nextSourceOffset>sourceOffset);sourceOffset=p.nextSourceOffset;
    }while(sourceOffset!=null);
    assert.deepEqual(ids,cp.coveredRuns.flatMap(k=>['b:'+k+':u','b:'+k+':a']));
  }
});
const grant=randomUUID(), id=randomUUID(), done={runId:id,user:'更早的要求',assistant:'答',status:'completed'};
const text=('潮🌊\n"\\'.repeat(5000))+'原始失败标记';
const turn=()=>({runId:randomUUID(),user:'现在',status:'pending'});
const record={toolCallId:'call_1',toolName:'forge_query',content:[{type:'text',text}]};
const ask=async(j,a)=>JSON.parse(await j.reader.read(a,new AbortController().signal));
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'fold-original-'));
  t.after(()=>rm(dir,{force:true,recursive:true,maxRetries:5}));
  const store=archiveStore(dir);
  const j=openJournal(store,grant,[{...done,status:'pending'}]);
  const [block]=j.capture([record,{...record,toolName:'archive_recall',toolCallId:'read'}]);
  assert.equal(j.rows.length,1);
  assert.equal((await ask(j,{action:'read',blockId:block.blockId})).offset,0);
  const summary=j.checkpoint('T1',[block],'阶段一');
  const merged=j.checkpoint('T2',[summary],'归并');
  await store.save(id,j.packet());await store.save(id,j.packet());
  return {dir,store,block,merged,summary};
}
test('reopen after T2: original survives twice; search uses original UTF16 offsets; repeated pages are stable',async t=>{
  const {dir,block,summary,merged}=await fixture(t);
  const j=openJournal(archiveStore(dir),grant,[done,turn()]);
  const hits=await ask(j,{action:'search',query:'原始失败'});
  assert.equal(hits.items[0].blockId,block.blockId);
  assert.equal(hits.items[0].offset,text.indexOf('原始失败'));
  assert.equal(hits.items[0].shadowedBy,summary.blockId);
  const blocks=(await ask(j,{action:'blocks'})).items;
  assert.equal(blocks.find(x=>x.blockId===summary.blockId).shadowedBy,merged.blockId);
  assert.deepEqual(blocks.find(x=>x.blockId===merged.blockId).sources,[summary.blockId]);
  const top=await ask(j,{action:'read',blockId:merged.blockId});
  assert.deepEqual(top.sources,[summary.blockId]);
  assert.deepEqual((await ask(j,{action:'read',blockId:top.sources[0]})).sources,[block.blockId]);
  for(let n=0;n<2;n++){
    let offset=0,value='';
    do {const a=await ask(j,{action:'read',blockId:block.blockId,offset});
      assert.ok(a.text.isWellFormed());assert.ok(JSON.stringify(a).length<=5200);
      value+=a.text;offset=a.nextOffset;
    }while(offset!==null);
    assert.equal(value,text);
  }
  assert.equal((await ask(j,{action:'user_messages'})).items.length,2);
});
test('only approved, retained completed runs; no other generation or background; prune physically removes file',async t=>{
  const {dir,store,block}=await fixture(t);
  for(const [key,turns] of [[grant,[]],[grant,[{...done,background:true}]],[randomUUID(),[done]],[grant,[{...done,userRemoved:true}]]]){
    const j=openJournal(store,key,[...turns,turn()]);
    assert.equal((await ask(j,{action:'read',blockId:block.blockId})).error,'NOT_AVAILABLE');
    assert.deepEqual((await ask(j,{action:'search',query:'原始失败'})).items,[]);
  }
  await store.prune([]);assert.deepEqual(await readdir(dir),[]);
});

import {openHistory,coveredHash} from '../runtime/history.mjs';
test('History is the publish gate; crash before publication, retry and delete never resurrect an orphan',async t=>{
  const root=await mkdtemp(join(tmpdir(),'fold-publish-')),dir=join(root,'history');
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const open=async()=>{const h=await openHistory(dir,undefined,{daily:true});await h.bindReplay({binding:'1'.repeat(64),epoch:1,revoked:false});return h;};
  let h=await open();
  await h.begin({requestId:randomUUID(),user:'测试',revision:h.revision},id);
  const j=openJournal(h.archive,grant,h.read().turns);j.capture([record]);
  await archiveStore(dir).save(id,j.packet());
  assert.equal((await h.archive.load(id,grant)).length,0);
  h=await open();assert.equal((await readdir(dir)).length,1);
  const next=randomUUID();await h.begin({requestId:randomUUID(),user:'问',revision:h.revision},next);
  const k=openJournal(h.archive,grant,h.read().turns);k.capture([record]);
  await h.finish(next,h.revision,'completed','答',undefined,undefined,k.packet());
  h=await open();assert.equal((await h.archive.load(next,grant))[0].text,text);
  await h.revise(h.revision,[]);assert.equal((await readdir(dir)).length,1);
});

test('same-ID history correction retires its receipts; leftover file after interrupted cleanup cannot revive them',async t=>{
  const {readFile,writeFile}=await import('node:fs/promises');
  const root=await mkdtemp(join(tmpdir(),'fold-revise-')),dir=join(root,'topic');
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  async function open(){const h=await openHistory(dir,undefined,{daily:true});await h.bindReplay({binding:'a'.repeat(64),epoch:1,revoked:false});return h;}
  const h=await open();await h.begin({requestId:randomUUID(),user:'原问题',revision:h.revision},id);
  const j=openJournal(h.archive,grant,h.read().turns);j.capture([record]);
  await h.finish(id,h.revision,'completed','原答',undefined,undefined,j.packet());
  const path=join(dir,'fold-original-'+id+'.gz'),old=await readFile(path);
  const {turns,revision}=h.read();turns[0].assistant='修订后';await h.revise(revision,turns);
  assert.deepEqual(await h.archive.load(id,grant),[]);await assert.rejects(readFile(path),{code:'ENOENT'});
  await writeFile(path,old);const cold=await open();assert.equal(cold.read().turns[0].assistant,'修订后');
  assert.deepEqual(await cold.archive.load(id,grant),[]);
});

test('cross-turn checkpoints survive reopen, merge C1->C2, recall originals without .gz grant, and invalidate on edit/delete/revoke',async t=>{
  const root=await mkdtemp(join(tmpdir(),'fold-cp-')),dir=join(root,'topic');
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  async function open(){const h=await openHistory(dir,undefined,{daily:true});await h.bindReplay({binding:'b'.repeat(64),epoch:1,revoked:false});return h;}
  let h=await open();
  const r1=randomUUID(),r2=randomUUID(),r3=randomUUID();
  for(const [rid,u,a] of [[r1,'第一问：协议约定只敲两下门','第一答：记住两下门'],[r2,'第二问：门换三次油漆','第二答：已记录油漆色号'],[r3,'第三问：继续写第十章','第三答：笃，笃。']]){
    await h.begin({requestId:randomUUID(),user:u,revision:h.revision},rid);
    await h.finish(rid,h.revision,'completed',a);
  }
  const turns=h.read().turns;
  const cp1={id:randomUUID(),tier:'C1',coveredRuns:[r1,r2],coveredHash:coveredHash(turns,[r1,r2]),
    summary:'[历史快照] 约定只敲两下门，门改过三次色。',sourceTokens:400,summaryTokens:60,createdAt:Date.now()};
  await h.commitCheckpoint(h.revision,cp1);
  // Survives cold reopen
  h=await open();
  assert.equal(h.checkpoints().length,1);assert.equal(h.checkpoints()[0].id,cp1.id);
  // Read-only recall works even with grant=null when checkpoints exist
  const pending={runId:randomUUID(),user:'现在',status:'pending'};
  const j=openJournal(null,null,[...h.read().turns,pending],h.checkpoints());
  assert.equal(j.packet(),undefined);
  const cpRead=await ask(j,{action:'read',blockId:`cp:${cp1.id}`});
  assert.equal(cpRead.text,cp1.summary);assert.deepEqual(cpRead.sources,[`b:${r1}:u`,`b:${r1}:a`,`b:${r2}:u`,`b:${r2}:a`]);
  const origRead=await ask(j,{action:'read',blockId:`b:${r1}:u`});
  assert.equal(origRead.text,'第一问：协议约定只敲两下门');
  const searchHit=await ask(j,{action:'search',query:'油漆色号'});
  assert.equal(searchHit.items[0].blockId,`b:${r2}:a`);assert.equal(searchHit.items[0].shadowedBy,`cp:${cp1.id}`);
  // Recursive C2 merges cp1 + r3 and replaces cp1 cleanly
  const cp2={id:randomUUID(),tier:'C2',coveredRuns:[r1,r2,r3],coveredHash:coveredHash(h.read().turns,[r1,r2,r3]),
    parentIds:[cp1.id],summary:'[历史快照 C2] 敲两下门 + 第十章开端。',sourceTokens:600,summaryTokens:70,createdAt:Date.now()};
  await h.commitCheckpoint(h.revision,cp2);
  assert.deepEqual(h.checkpoints().map(c=>c.id),[cp2.id]);
  // Partial overlap rejected
  await assert.rejects(()=>h.commitCheckpoint(h.revision,{...cp1,id:randomUUID(),coveredRuns:[r2,r3],coveredHash:coveredHash(h.read().turns,[r2,r3])}),/CHECKPOINT_OVERLAP/);
  // Editing a covered turn invalidates cp2 immediately (forgetting > cache)
  const snap=h.read();snap.turns[1].assistant='删去油漆细节';
  await h.revise(snap.revision,snap.turns);
  assert.deepEqual(h.checkpoints(),[]);
  // Re-commit on revised turns, then deleting a covered turn invalidates it
  const cp3={id:randomUUID(),tier:'C1',coveredRuns:[r1,r2],coveredHash:coveredHash(h.read().turns,[r1,r2]),
    summary:'[历史快照 C1] 仅保留敲两下门。',sourceTokens:350,summaryTokens:45,createdAt:Date.now()};
  await h.commitCheckpoint(h.revision,cp3);
  assert.equal(h.checkpoints().length,1);
  const snap2=h.read();await h.revise(snap2.revision,snap2.turns.slice(1));
  assert.deepEqual(h.checkpoints(),[]);
  // Revoking replay clears checkpoints too
  const cp4={id:randomUUID(),tier:'C1',coveredRuns:[r2,r3],coveredHash:coveredHash(h.read().turns,[r2,r3]),
    summary:'[历史快照 C1] 仅二三轮。',sourceTokens:350,summaryTokens:45,createdAt:Date.now()};
  await h.commitCheckpoint(h.revision,cp4);
  assert.equal(h.checkpoints().length,1);
  await h.revokeReplay();
  assert.deepEqual(h.checkpoints(),[]);
});
