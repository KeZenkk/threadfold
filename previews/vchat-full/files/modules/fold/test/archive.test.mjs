import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {archiveStore,openJournal} from '../runtime/archive.mjs';

const grant=randomUUID(), id=randomUUID(), done={runId:id,user:'更早的要求',assistant:'答',status:'completed'};
const text=('潮🌊\n"\\'.repeat(5000))+'原始失败标记';
const turn=()=>({runId:randomUUID(),user:'现在',status:'pending'});
const record={toolCallId:'call_1',toolName:'forge_query',content:[{type:'text',text}]};
const ask=async(j,a)=>JSON.parse(await j.reader.read(a,new AbortController().signal));
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'fold-original-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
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

import {openHistory} from '../runtime/history.mjs';
test('History is the publish gate; crash before publication, retry and delete never resurrect an orphan',async t=>{
  const root=await mkdtemp(join(tmpdir(),'fold-publish-')),dir=join(root,'history');
  t.after(()=>rm(root,{recursive:true,force:true}));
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
  t.after(()=>rm(root,{recursive:true,force:true}));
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
