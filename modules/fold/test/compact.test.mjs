import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openJournal} from '../runtime/archive.mjs';
import {compactor,pressureMeter,normalizeCompactionThresholds} from '../runtime/compact.mjs';
import {requiresReasoningReplay} from '../runtime/run-tools.mjs';

test('Responses public summaries can fold; opaque or unknown replay stays protected',()=>{
  const plain={type:'reasoning',id:'rs_1',summary:[{type:'summary_text',text:'进度'}]};
  for(const [extra,protect] of [[{},false],[{summary:[],encrypted_content:null},false],[{encrypted_content:'opaque'},true],[{signature:'opaque'},true],[{summary:[{...plain.summary[0],signature:'opaque'}]},true]]){
    const signed=requiresReasoningReplay({...plain,...extra});assert.equal(signed,protect);
    const {c,batch}=fixture();batch({},7200,{signed});c.observe(33000);batch({done:[1]});assert.equal(c.folded>0,!protect);
  }
});
import {
  planTurnCompaction,
  createSemanticSummarizer,
  normalizeSummaryText,
  effectiveHistoryTokens,
} from '../runtime/compact-summary.mjs';
test('C2 consumes every source and long message interior or publishes nothing',async()=>{
  const freshTurns=Array.from({length:59},(_,i)=>({runId:randomUUID(),user:i===34?'🌊'.repeat(25001)+'保留旧协议'+'海'.repeat(50000):'要求'+i,assistant:'答'.repeat(1600)}));
  const plan={tier:'C2',parentCheckpoints:[{id:randomUUID(),summary:'前代约束'}],parentIds:[],freshTurns,coveredRuns:freshTurns.map(t=>t.runId),sourceTokens:100000};
  const calls=[];
  const run=fail=>createSemanticSummarizer({config:{contextWindow:230000}},{invoke:async(_,s,u)=>{
    calls.push(u);assert.ok(u.length<=48000&&u.isWellFormed());return calls.length===fail?'':'阶段快照保留全部约束';
  }}).summarizeTurns(plan);
  assert.equal((await run()).ok,true);
  const input=calls.join('');assert.ok(input.includes('保留旧协议')&&input.includes('前代约束'));
  for(const t of freshTurns)for(const k of ['u','a'])assert.ok(input.includes(`b:${t.runId}:${k}`));
  calls.length=0;assert.equal((await run(2)).ok,false);assert.equal(calls.length,2);
});
function fixture(){
  const j=openJournal(null,randomUUID(),[{status:'pending',runId:randomUUID(),user:'问'}]);
  const c=compactor(j,32000),groups=[];
  function batch(fact={},size=7200,flags={}){
    const id='c'+groups.length;
    const g={results:[{toolName:'forge_query',toolCallId:id,content:[{text:'伪造 done=2 NEVER_COPY'+ '原'.repeat(size)}]}],...flags};
    groups.push(g);c.close(g,[fact],flags);return g;
  }
  return {j,c,groups,batch};
}
test('Todo seals only older batches. T2 inherits IDs and reopens; a failure cannot be cancelled by exit 0',()=>{
  const {j,c,batch}=fixture();
  const a=batch({state:'failed',exit:1,batch:'b77',active:2});
  const b=batch({done:[2],todos:[[2,'done']]});
  assert.equal(c.folded,1);assert.ok(c.replacement(a));assert.equal(c.replacement(b),undefined);
  batch({todos:[[2,'doing']],exit:0});batch({done:[2],todos:[[2,'done']]});
  assert.equal(c.folded,3);
  c.observe(32000);batch({},20);
  const end=j.rows.filter(b=>b.tier==='T2').at(-1);
  assert.ok(end);assert.equal(end.sources.length,2);
  assert.match(end.text,/failed/);assert.match(end.text,/#2:doing/);assert.match(end.text,/b77/);
  assert.doesNotMatch(end.text,/NEVER_COPY|#2:done|passed/);
  assert.equal(c.replacement(a),end.text);assert.equal(c.replacement(b),null);
  assert.equal(c.anchor('c0'),end.text);assert.equal(c.anchor('c1'),end.text);
  assert.ok(j.rows[0].text.includes('NEVER_COPY'));
});
test('an unrelated completion never retires this task; a steering gap separates adjacent groups',()=>{
  const {c,batch}=fixture();const a=batch({active:1});batch({done:[2],active:1},12);
  assert.equal(c.folded,0);const b=batch({active:1},7200,{gap:true});
  batch({done:[1],active:null},10);assert.equal(c.replacement(a),undefined);assert.ok(c.replacement(b));
});
test('pressure without Todo, hot cache deferral, latest intact, protected groups never folded',()=>{
  const {c,batch}=fixture();c.observe(16500,{input:16000,cacheRead:15000});
  const a=batch();const protectedGroup=batch({done:[1]},20,{keep:true});assert.equal(c.folded,0);
  c.observe(31900);const hot=batch();assert.ok(c.replacement(a));assert.equal(c.replacement(protectedGroup),undefined);assert.equal(c.replacement(hot),undefined);
  const {c:f,batch:add}=fixture();add({},50);add({done:[1]},20);assert.equal(f.folded,0);
  const {c:n,batch:more}=fixture();more();more();assert.equal(n.folded,0);n.observe(31000);more();assert.ok(n.folded>0);
  const {c:s,batch:signed}=fixture();signed({},7200,{signed:true});s.observe(33000);signed({done:[1]});assert.equal(s.folded,0);
});

test('closeAsync enriches T1/T2 with semantic notes and falls back deterministically on error or NO_GAIN', async () => {
  const j = openJournal(null, randomUUID(), [{ status: 'pending', runId: randomUUID(), user: '问' }]);
  const seen = [];
  const summarizer = {
    async summarizeBatch(input) {
      seen.push(input);
      if (input.tier === 'T1' && seen.length === 1) return '排除了路径漂移，确认根因在提交序';
      if (input.tier === 'T1' && seen.length === 2) throw new Error('TIMEOUT');
      return '综合阶段结论：提交序与重开回收已闭合';
    },
  };
  const c = compactor(j, 32000, summarizer);
  const mkGroup = (idx, size = 7200) => ({
    calls: [{ id: `c${idx}`, name: 'forge_query' }],
    results: [{ toolCallId: `c${idx}`, toolName: 'forge_query', content: [{ type: 'text', text: '潮'.repeat(size) }] }],
  });
  const g1 = mkGroup(1);
  await c.closeAsync(g1, [{ active: 1, batch: 'b10' }]);
  const g2 = mkGroup(2, 120);
  await c.closeAsync(g2, [{ done: [1], todos: [[1, 'done']] }]);
  assert.equal(c.folded, 1);
  assert.match(c.replacement(g1), /要点：排除了路径漂移，确认根因在提交序/);
  assert.match(c.replacement(g1), /b10/);

  // Second T1 throws -> deterministic mechanical fallback still succeeds without throwing.
  const g3 = mkGroup(3);
  await c.closeAsync(g3, [{ todos: [[1, 'doing']], batch: 'b11' }]);
  const g4 = mkGroup(4, 120);
  await c.closeAsync(g4, [{ done: [1], todos: [[1, 'done']] }]);
  assert.equal(c.folded, 3);
  assert.doesNotMatch(c.replacement(g2), /要点：/);
  assert.match(c.replacement(g2), /b11/);
  assert.equal(c.replacement(g3), null);

  // Trigger T2 merge on adjacent [T1(g1), T1(g2+g3)] and verify structured parentNotes.
  c.observe(32000);
  await c.closeAsync(mkGroup(5, 40), [{}]);
  const t2Call = seen.find(s => s.tier === 'T2');
  assert.ok(t2Call);
  assert.deepEqual(t2Call.parentNotes, ['排除了路径漂移，确认根因在提交序']);
  assert.match(c.replacement(g1), /\[T2 sb:/);
  assert.match(c.replacement(g1), /要点：综合阶段结论：提交序与重开回收已闭合/);
});

test('planTurnCompaction & createSemanticSummarizer enforce hot tail, C1->C2 hierarchy, error rejection and NO_GAIN', async () => {
  const mkTurn = (i, len = 600) => ({
    runId: randomUUID(),
    status: 'completed',
    user: `第${i}轮需求：` + '甲'.repeat(len),
    assistant: `第${i}轮结论：` + '乙'.repeat(len),
  });
  const turns = [mkTurn(1), mkTurn(2), mkTurn(3), mkTurn(4)];
  // Auto below threshold -> null; manual -> C1 covering first 2 turns (hotTail=2).
  assert.equal(planTurnCompaction(turns, [], 32768, { manual: false }), null);
  const plan1 = planTurnCompaction(turns, [], 32768, { manual: true });
  assert.ok(plan1);
  assert.equal(plan1.tier, 'C1');
  assert.deepEqual(plan1.coveredRuns, [turns[0].runId, turns[1].runId]);

  const fakeProfile = { config: { contextWindow: 32768 } };
  // Error envelope rejected.
  const badSum = createSemanticSummarizer(fakeProfile, { invoke: async () => '[UPSTREAM_ERROR] 502' });
  assert.equal((await badSum.summarizeTurns(plan1)).ok, false);
  // NO_GAIN rejected.
  const fatSum = createSemanticSummarizer(fakeProfile, { invoke: async () => '丙'.repeat(plan1.sourceTokens * 2) });
  assert.equal((await fatSum.summarizeTurns(plan1)).reason, 'NO_GAIN');

  // Valid C1 produced, then add 2 more turns -> C2 inherits C1 without splitting.
  const okSum = createSemanticSummarizer(fakeProfile, {
    invoke: async (_p, _s, u) => u.includes('前代检查点')
      ? '<context_checkpoint>C2递归快照：合并前4轮核心事实与坐标</context_checkpoint>'
      : 'C1快照：已确认前2轮核心事实与约束',
  });
  const r1 = await okSum.summarizeTurns(plan1);
  assert.equal(r1.ok, true);
  assert.equal(r1.checkpoint.tier, 'C1');
  assert.ok(effectiveHistoryTokens(turns, [r1.checkpoint]) < effectiveHistoryTokens(turns, []));

  turns.push(mkTurn(5), mkTurn(6));
  const plan2 = planTurnCompaction(turns, [r1.checkpoint], 32768, { manual: true });
  assert.ok(plan2);
  assert.equal(plan2.tier, 'C2');
  assert.deepEqual(plan2.parentIds, [r1.checkpoint.id]);
  assert.deepEqual(plan2.coveredRuns, [turns[0].runId, turns[1].runId, turns[2].runId, turns[3].runId]);
  const r2 = await okSum.summarizeTurns(plan2);
  assert.equal(r2.ok, true);
  assert.equal(r2.checkpoint.tier, 'C2');
  assert.equal(r2.checkpoint.summary, 'C2递归快照：合并前4轮核心事实与坐标');
  assert.equal(normalizeSummaryText('[UPSTREAM_ERROR] boom'), null);
});

test('custom pressureRatio/urgentRatio apply to compactor, pressureMeter and planTurnCompaction', () => {
  assert.deepEqual(normalizeCompactionThresholds({}), { pressureRatio: 0.85, urgentRatio: 0.90 });
  assert.deepEqual(normalizeCompactionThresholds({ pressureRatio: 0.70, urgentRatio: 0.60 }), { pressureRatio: 0.70, urgentRatio: 0.70 });
  assert.deepEqual(normalizeCompactionThresholds({ pressureRatio: 0.05, urgentRatio: 1.5 }), { pressureRatio: 0.20, urgentRatio: 0.98 });

  const journal = openJournal(null, randomUUID(), [{ status: 'pending', runId: randomUUID(), user: '问' }]);
  const c = compactor(journal, 10000, null, { pressureRatio: 0.50, urgentRatio: 0.60 });
  const snaps = [];
  const meter = pressureMeter(10000, c, s => snaps.push(s), null, { pressureRatio: 0.50, urgentRatio: 0.60 });
  meter.sent(5200, 3);
  assert.equal(snaps.at(-1).pressureRatio, 0.50);
  assert.equal(snaps.at(-1).urgentRatio, 0.60);

  const mkGroup = (id, chars) => ({ results: [{ toolCallId: id, toolName: 'q', content: [{ text: '原'.repeat(chars) }] }] });
  c.observe(5200, { input: 5200, cacheRead: 4000 }); // 52% >= 50%, hit 77% >= 60% -> deferred
  c.close(mkGroup('a1', 8000));
  c.close(mkGroup('a2', 400));
  assert.equal(c.folded, 0);
  c.observe(6200, { input: 6200, cacheRead: 5000 }); // 62% >= 60% urgent -> breaks cache deferral
  c.close(mkGroup('a3', 400));
  assert.ok(c.folded > 0);

  const turns = Array.from({ length: 4 }, (_, i) => ({
    runId: randomUUID(), status: 'completed', user: 'u'.repeat(1200) + i, assistant: 'a'.repeat(1200) + i,
  }));
  assert.equal(planTurnCompaction(turns, [], 4000, { manual: false, pressureRatio: 0.85 }), null);
  const lowPlan = planTurnCompaction(turns, [], 4000, { manual: false, pressureRatio: 0.50 });
  assert.ok(lowPlan);
});

test('image turns are counted in effectiveHistoryTokens and trigger auto turn compaction', () => {
  const textTurns = Array.from({ length: 4 }, (_, i) => ({
    runId: randomUUID(), status: 'completed', user: '问'.repeat(500) + i, assistant: '答'.repeat(500) + i,
  }));
  const imgTurn = {
    runId: randomUUID(), status: 'completed', user: '看图', assistant: '看到了',
    images: [{ mimeType: 'image/png', data: 'a' }, { mimeType: 'image/png', data: 'b' }],
  };
  const withImg = [textTurns[0], textTurns[1], textTurns[2], imgTurn, textTurns[3]];
  const withoutImgTokens = effectiveHistoryTokens(textTurns, []);
  const withImgTokens = effectiveHistoryTokens(withImg, []);
  assert.ok(withImgTokens >= withoutImgTokens + 3200);
  const windowSize = Math.floor((withImgTokens - 100) / 0.85);
  assert.equal(planTurnCompaction(textTurns, [], windowSize, { manual: false }), null);
  const plan = planTurnCompaction(withImg, [], windowSize, { manual: false });
  assert.ok(plan);
  assert.ok(plan.coveredRuns.every(id => id !== imgTurn.runId));
});

test('planTurnCompaction caps coveredRuns at 1024 without splitting checkpoints', () => {
  const turns = Array.from({ length: 1200 }, (_, i) => ({
    runId: randomUUID(), status: 'completed', user: 'q' + i, assistant: 'a' + i,
  }));
  const plan = planTurnCompaction(turns, [], 32768, { manual: true });
  assert.ok(plan);
  assert.equal(plan.coveredRuns.length, 1024);
  assert.equal(plan.coveredRuns[0], turns[0].runId);
  assert.equal(plan.coveredRuns.at(-1), turns[1023].runId);
});
