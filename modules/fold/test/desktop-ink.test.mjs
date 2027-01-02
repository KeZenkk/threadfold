import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopInk, inkScope, instruction } from '../native/desktop-ink.mjs';
import { createInk } from '../runtime/ink.mjs';
import { bindAbilities, createToolRun } from '../runtime/run-tools.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { openHistory } from '../runtime/history.mjs';

// Fake codec for lifecycle tests only; deployment uses the platform key store.
const store = {isEncryptionAvailable:()=>true, encryptString:s=>Buffer.from(s), decryptString:b=>b.toString()};
const policy = desktopInk(store, 'scope-A', ['canary-value']);
const signal = new AbortController().signal;
const proof = {ink:'mark_history'};

test('reopened Ink keeps exact progress boundaries; parallel receipts, legacy, budget, checkpoint', async () => {
  const {project,wireEstimate}=await import('../runtime/context.mjs');
  const {replayProse}=await import('../runtime/tool-cards.mjs');
  const runId=randomUUID(), next=randomUUID();
  const cards=['a','b','c','d'].map((id,i)=>({id,state:'ok',progress:['A🐋\n',' B',undefined,'C'][i]}));
  const turn=replayProse({runId,status:'completed',user:'ask',assistant:'D',cards});
  assert.equal(turn.assistant,'A🐋\n BCD');
  const packet=policy.seal(runId,['b','c','d',undefined].map((callId,i)=>({tool:'calculator',callId,text:'R'+i})));
  const ink=createInk(policy,signal).begin(next,signal,[packet]);
  const turns=[turn,{runId:next,status:'pending',user:'next'}];
  const replay=project({turns},next,null,null,[],ink,true);
  const input=JSON.stringify({messages:[{role:'system'},{role:'user',content:'ask'},{role:'assistant',content:turn.assistant},{role:'user',content:'next'}]});
  const flat=rows=>rows.map(r=>r.name==='threadfold_ink'?JSON.parse(r.content.split('\n')[1]).text:r.content);
  const expanded=replay.attachInk(input,4000);
  assert.deepEqual(flat(JSON.parse(expanded).messages).slice(1),['ask','A🐋\n B','R0','R1','C','R2','D','R3','next']);
  assert.equal(replay.attachInk(input,4000),expanded);
  assert.equal(replay.attachInk(input,wireEstimate(input)),input);
  for(let n=wireEstimate(input);n<wireEstimate(expanded)+4;n++)assert.ok(wireEstimate(replay.attachInk(input,n))<=n);
  const checkpoints=[{id:'k',tier:1,coveredRuns:[runId],summary:'compressed'}];
  const cp=project({turns,checkpoints},next,null,null,[],ink,true);
  const body=JSON.stringify({messages:[{role:'system'},{role:'user'},{role:'assistant',content:'已载入上述历史检查点。'}]});
  assert.deepEqual(flat(JSON.parse(cp.attachInk(body,4000)).messages).slice(2),['已载入上述历史检查点。','R0','R1','R2','R3']);
  ink.settle(false);
  assert.throws(()=>replay.checkInk(),/STALE_EVIDENCE/);
});

test('VAbility: every desktop get manual teaches inline ink, including future packs', async () => {
  const profile = {...createModelProfile({baseUrl:'https://example.org/v1',modelId:'test',contextWindow:32768},'model-key-test'), desktop:true,evidence:{ink:policy}};
  const refs = ['project','desktop-native','memory','proposal','archive','future-pack'];
  const catalog = bindAbilities(refs.map(id=>({id,version:'1',manual:id,readers:[]})),profile);
  for (const ref of refs) {
    const action='get';
    const run = createToolRun(catalog,profile,randomUUID());
    const result = await run.tools.find(t=>t.name==='vability').execute('1',{ref,action},signal);
    const {manual} = JSON.parse(result.content[0].text);
    assert.ok(manual.startsWith(ref));
    assert.equal(manual.split(instruction).length,2);
    assert.match(manual,/"ink":"mark_history"/);
    assert.match(manual,/普通探路.*不要标记/);
  }
});

test('desktop FC: guide never activates a tool; reserved extension fields and live revocation',async()=>{
  const profile={...createModelProfile({baseUrl:'https://example.org/v1',modelId:'test',contextWindow:32768},'model-key-test'),desktop:true,evidence:{ink:policy}};
  const seen=[];
  const reader={name:'paint',description:'sample',parameters:{type:'object',properties:{tool:{type:'string'},ink:{type:'string'}},required:['tool','ink'],additionalProperties:false},read:async input=>{seen.push(input);return 'ok';}};
  const catalog=bindAbilities([{id:'extension',version:'1',manual:'demo',readers:[reader]}],profile);
  const run=createToolRun(catalog,profile,randomUUID());
  const [guide,fc]=run.tools;
  assert.deepEqual(guide.parameters.properties.action.enum,['list','get']);
  for(const action of ['load','unload'])await assert.rejects(guide.execute('bad',{ref:'extension',action},signal),/list\/get/);
  const args={tool:'paint',arguments:{tool:'brush',ink:'blue'},ink:'mark_history'};
  await fc.execute('1',args,signal);
  assert.deepEqual(seen,[args.arguments]);
  assert.match(catalog.get('extension').manual,/arguments/);
  await assert.rejects(fc.execute('2',{...args,extra:1},signal),/invalid arguments/);
  profile.revoke();
  await assert.rejects(fc.execute('3',args,signal));
  assert.equal(seen.length,1);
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
  assert.deepEqual(policy.unseal(packet),[{tool:'calculator',text:'1357',callId:'keep'}]);
  draft.settle(false);
  assert.deepEqual(ink.begin(randomUUID(),signal).rows(id),[]);
});

test('desktop ink scope binds only role and topic: model, prompt, endpoint, key and plugins do not invalidate it', () => {
  const scope = inkScope('topic_a', 'role_a');
  assert.equal(inkScope('topic_a', 'role_a'), scope);
  assert.notEqual(inkScope('topic_b', 'role_a'), scope);
  assert.notEqual(inkScope('topic_a', 'role_b'), scope);
  assert.equal(inkScope.length, 2, 'inkScope takes only topicId and roleId, no model/system/key/plugin slots');
  const sealedByA = desktopInk(store, inkScope('topic_a', 'role_a'), []).seal('run-1', [{tool:'calculator',text:'731'}]);
  assert.deepEqual(desktopInk(store, scope, []).unseal(sealedByA), [{tool:'calculator',text:'731'}]);
  assert.deepEqual(desktopInk(store, inkScope('topic_b', 'role_a'), []).unseal(sealedByA), []);
});

test('desktop ink survives endpoint/credential replay.runs reset, but still drops on edit and revoke', async t => {
  const base = await mkdtemp(join(tmpdir(), 'fold-ink-survive-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(base, 'history'), policyHash = 'd'.repeat(64), grant = { binding: 'b'.repeat(64), epoch: 1, revoked: false, policy: policyHash };
  let h = await openHistory(dir);
  await h.bindReplay(grant);
  const id = randomUUID();
  await h.begin({ requestId: randomUUID(), user: 'question-1', revision: h.revision }, id);
  const draft = createInk(policy, signal).begin(id, signal);
  draft.stage('keep', 'calculator', 'receipt-731', proof);
  await h.finish(id, h.revision, 'completed', 'answer-1', undefined, undefined, undefined, draft.packet());
  // Reopen with the same policy, then simulate endpoint change resetting replay.runs via selectReplay.
  h = await openHistory(dir);
  await h.bindReplay(grant);
  await h.selectReplay({ policy: policyHash, binding: 'c'.repeat(64), preset: 'c'.repeat(64), existingOnly: false });
  assert.deepEqual(h.inkPackets().map(p => p.runId), [id], 'receipt survives replay.runs reset');
  // Editing that turn still removes its receipts.
  await h.revise(h.revision, [{ ...h.read().turns[0], user: 'edited-question' }]);
  assert.equal(h.inkPackets().length, 0);
  // Re-add a receipt and confirm revokeReplay still clears all.
  const id2 = randomUUID();
  await h.begin({ requestId: randomUUID(), user: 'question-2', revision: h.revision }, id2);
  const draft2 = createInk(policy, signal).begin(id2, signal);
  draft2.stage('keep', 'calculator', 'receipt-999', proof);
  await h.finish(id2, h.revision, 'completed', 'answer-2', undefined, undefined, undefined, draft2.packet());
  assert.equal(h.inkPackets().length, 1);
  await h.revokeReplay();
  assert.equal(h.inkPackets(), undefined);
});

for (const change of ['edit','delete','revoke','replace']) test(`desktop ink: cold read, then ${change} drops old receipt`,async t=>{
  const base=await mkdtemp(join(tmpdir(),'fold-ink-test-'));
  t.after(()=>rm(base,{recursive:true,force:true,maxRetries:5}));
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

test('UI shows only sealed Ink for this run and call, not requested, failed, legacy plaintext or revoked data',async()=>{
  const {inkForDisplay,toRows}=await import('../native/project-view.mjs');
  const {planEdit}=await import('../native/edits.mjs');
  const runId=randomUUID(), identity=()=>({id:'q'});
  const cards=['first','keep','fail'].map(id=>({id,name:'forge_query',state:id==='fail'?'failed':'ok',key:'project',args:'{"ink":"mark_history"}',receipt:'old ordinary output'}));
  const turns=[{runId,cards,status:'completed',user:'ask',assistant:'answer'}];
  const rows=toRows(turns,identity);
  const draft=createInk(policy,signal).begin(runId,signal);
  draft.stage('first','forge_query','canary-value',proof);
  draft.stage('keep','forge_query','exact\nretained',proof);
  assert.equal(draft.stage('over','forge_query','a'.repeat(32768),proof),'CAPACITY');
  const packets=[draft.packet()], display=inkForDisplay(packets,policy);
  const shown=rows.map(display);
  assert.deepEqual(shown[1].assistantSegments.flatMap(s=>s.tool_calls??[]).map(c=>c.foldInk),[undefined,'exact\nretained',undefined]);
  assert.doesNotMatch(JSON.stringify(shown),/old ordinary|canary-value/);
  assert.equal(planEdit(turns,identity,shown,shown,undefined,display),null);
  const edited=planEdit(turns,identity,shown,[{...shown[0],content:'edited'},shown[1]],undefined,display);
  assert.doesNotMatch(JSON.stringify(edited),/exact|foldInk/);
  assert.doesNotMatch(JSON.stringify(toRows(turns,identity)),/exact|foldInk|old ordinary/);
  assert.deepEqual(rows.map(inkForDisplay([],policy)),rows);
  assert.deepEqual(rows.map(inkForDisplay(packets,desktopInk(store,'other',[]))),rows);
  const stopped={...rows[1],finishReason:'cancelled'};
  assert.deepEqual(display(stopped).assistantSegments,shown[1].assistantSegments);
  const wrong=policy.seal(runId,[{tool:'forge_query',callId:'fail',text:'not a success'}]);
  assert.equal(inkForDisplay([wrong],policy)(stopped),stopped);
  for(const patch of [{id:randomUUID()},{finishReason:'failed'}]){
    const row={...rows[1],...patch};assert.equal(display(row),row);
  }
  const old=policy.seal(runId,[{tool:'calculator',text:'1357'}]);
  const legacy=inkForDisplay([old],policy)(rows[1]).assistantSegments[0].tool_calls[0];
  assert.equal(legacy.foldInkOnly,true);assert.equal(legacy.foldInk,'1357');
});
