import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopInk, instruction } from '../native/desktop-ink.mjs';
import { createInk } from '../runtime/ink.mjs';
import { bindAbilities, createToolRun } from '../runtime/run-tools.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { openHistory } from '../runtime/history.mjs';

// Fake codec for lifecycle tests only; deployment uses the platform key store.
const store = {isEncryptionAvailable:()=>true, encryptString:s=>Buffer.from(s), decryptString:b=>b.toString()};
const policy = desktopInk(store, 'scope-A', ['canary-value']);
const signal = new AbortController().signal;
const proof = {ink:'mark_history'};

test('VAbility: every desktop get/load manual teaches inline ink, including future packs', async () => {
  const profile = {...createModelProfile({baseUrl:'https://example.org/v1',modelId:'test',contextWindow:32768},'model-key-test'), desktop:true,evidence:{ink:policy}};
  const refs = ['project','desktop-native','memory','proposal','archive','future-pack'];
  const catalog = bindAbilities(refs.map(id=>({id,version:'1',manual:id,readers:[]})),profile);
  for (const ref of refs) for (const action of ['get','load']) {
    const run = createToolRun(catalog,profile,randomUUID());
    const result = await run.tools.find(t=>t.name==='vability').execute('1',{ref,action},signal);
    const {manual} = JSON.parse(result.content[0].text);
    assert.ok(manual.startsWith(ref));
    assert.equal(manual.split(instruction).length,2);
    assert.match(manual,/"ink":"mark_history"/);
    assert.match(manual,/普通探路.*不要标记/);
  }
});

test('desktop ink: explicit only, scoped, bounded, no failed or sensitive payloads', () => {
  const id=randomUUID(), ink=createInk(policy,signal), draft=ink.begin(id,signal);
  draft.stage('skip','calculator','unmarked');
  for (const text of ['canary-value','Authorization: Bearer example','a'.repeat(32769)]) {
    assert.equal(draft.stage('deny','read_note',text,proof),'SENSITIVE_OR_OVERSIZE');
  }
  assert.equal(draft.packet(),undefined);
  draft.stage('keep','calculator','1357',proof);
  const packet=draft.packet();
  assert.equal(desktopInk({...store,encryptString(){throw Error('locked');}},'scope-A',[]).seal(id,[]),undefined);
  assert.equal(desktopInk(store,'scope-B',[]).unseal(packet).length,0);
  assert.equal(policy.unseal({...packet,runId:randomUUID()}).length,0);
  assert.equal(policy.unseal({...packet,data:'bad'}).length,0);
  assert.deepEqual(policy.unseal(packet),[{tool:'calculator',text:'1357'}]);
  draft.settle(false);
  assert.deepEqual(ink.begin(randomUUID(),signal).rows(id),[]);
});

for (const change of ['edit','delete','revoke','replace']) test(`desktop ink: cold read, then ${change} drops old receipt`,async t=>{
  const base=await mkdtemp(join(tmpdir(),'fold-ink-test-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const dir=join(base,'history'), grant={binding:'a'.repeat(64),epoch:1,revoked:false};
  let h=await openHistory(dir);
  await h.bindReplay(grant);
  const id=randomUUID();
  await h.begin({requestId:randomUUID(),user:'first',revision:h.revision},id);
  const draft=createInk(policy,signal).begin(id,signal);
  draft.stage('keep','calculator','1357',proof);
  await h.finish(id,h.revision,'completed','done',undefined,undefined,undefined,draft.packet());
  assert.equal(h.read().inkPackets,undefined);
  assert.equal(h.peek().inkPackets,undefined);
  h=await openHistory(dir);
  assert.equal(h.inkPackets(),undefined);
  await h.bindReplay(grant);
  const fresh=createInk(policy,signal).begin(randomUUID(),signal,h.inkPackets());
  assert.equal(fresh.rows(id).length,1);
  assert.match(fresh.rows(id)[0].row.content,/1357/);
  if(change==='revoke') await h.revokeReplay();
  if(change==='edit') await h.revise(h.revision,[{...h.read().turns[0],assistant:'edited'}]);
  if(change==='delete') await h.revise(h.revision,[]);
  if(change==='replace') {
    const next=randomUUID();
    await h.regenerate(h.revision,id,next);
    await h.finish(next,h.revision,'completed','new answer');
  }
  assert.equal(JSON.parse(await readFile(join(dir,'history.json'),'utf8')).inkPackets,undefined);
});
