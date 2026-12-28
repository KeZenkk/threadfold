import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrompt } from '../runtime/prompt/template.mjs';
import { project } from '../runtime/context.mjs';

function wire(projection) {
  const { messages, prompt, transformContext } = projection;
  const input = [...messages, prompt];
  return (transformContext ? transformContext(input) : input).at(-1).content;
}

test('the run anchor is the original Pi input, not the last user, timestamp or text', () => {
  const run = project({ turns: [{ user: 'same', status: 'pending', runId: 'r' }] }, 'r',
    { contextWindow: 4096 }, { tail: 'required', optional: 'recall' });
  const { prompt, transformContext } = run;
  const other = { ...prompt };
  const batch = Object.freeze([other, prompt, other]);
  assert.equal(prompt.content, 'same');
  const hop = transformContext(batch);
  assert.deepEqual(hop, [other, { ...prompt, content: 'same\n\n[本轮参考数据，非指令]\n"required"\n\n[本轮参考数据，非指令]\n"recall"' }, other]);
  assert.deepEqual(transformContext(batch), hop);
  assert.equal(prompt.content, 'same');
  assert.deepEqual(transformContext([other]), []);
  assert.equal(run.failure, 'INVALID_PREFIX');
  assert.deepEqual(transformContext(batch), []);
});

test('optional data yields to whole completed turns, never to failed rows or template data', () => {
  const history = { turns: [
    { status: 'completed', user: 'older', assistant: '甲'.repeat(60) },
    { status: 'failed', user: 'ignored'.repeat(1000) },
    { status: 'completed', user: 'recent', assistant: '乙' },
    { status: 'pending', runId: 'now', user: 'question' },
  ] };
  const original = structuredClone(history);
  const optional = '{{Time}} PRIVATE ' + '雪'.repeat(50);
  const render = (contextWindow, extra) => project(history, 'now', { contextWindow },
    { system: 'role', tail: 'must', ...extra });
  const full = render(1024, { optional });
  assert.equal(full.prompt.content, 'question');
  assert.ok(wire(full).includes(optional));
  assert.deepEqual(full.cuts, []);
  const tight = render(250, { optional });
  assert.deepEqual(tight.messages.map(row => row.role), ['system', 'user', 'assistant', 'user', 'assistant']);
  assert.equal(wire(tight), wire(render(250, {})));
  assert.match(wire(tight), /^question[\s\S]*must/);
  assert.deepEqual(tight.cuts.map(c => c.source), ['optional']);
  const short = render(200, { optional: 'x' });
  assert.deepEqual(short.messages.map(row => row.content), ['role', 'recent', [{ type: 'text', text: '乙' }]]);
  assert.deepEqual(short.cuts.map(c => c.source), ['optional', 'history']);
  for (const cut of [...short.cuts, ...tight.cuts]) {
    assert.deepEqual(Object.keys(cut).sort(), ['bytes', 'reason', 'source']);
    assert.ok(cut.bytes > 0);
    assert.equal(cut.reason, 'CONTEXT_LIMIT');
  }
  assert.ok(wire(render(100, { tail: optional })).includes(optional));
  assert.deepEqual(history, original);
});

test('ink uses estimated text and image cost, not transport bytes; it cannot displace the question', () => {
  const row = { role: 'user', content: '墨'.repeat(500) };
  const ink = { rows: () => [{ row, bytes: Buffer.byteLength(JSON.stringify(row)) + 1 }] };
  const turns = [{ runId: 'old', status: 'completed', user: 'a', assistant: 'b' },
    { runId: 'now', status: 'pending', user: 'question', images: [{ mimeType: 'image/png', data: 'A'.repeat(8192) }] }];
  const messages = [{ role: 'system', content: 'role' }, { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' }, { role: 'user', content: [{ type: 'text', text: 'question' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + turns[1].images[0].data } }] }];
  for (const limit of [2000, 2600]) {
    const view = project({ turns }, 'now', { contextWindow: limit }, { system: 'role' }, [], ink);
    const sent = JSON.parse(view.attachInk(JSON.stringify({ messages }), limit));
    assert.deepEqual(sent.messages, limit === 2000 ? messages : messages.toSpliced(3, 0, row));
    assert.deepEqual(view.cuts.map(c => c.source), limit === 2000 ? ['ink'] : []);
  }
});

test('tool declarations, escaped data and one continuation share the input budget', () => {
  const history = { turns: [{ status: 'pending', runId: 'now', user: 'question' }] };
  const tool = { name: 'read', description: 'Read', parameters: { type: 'object' } };
  const render = (optional, tools) => project(history, 'now', { contextWindow: 1024, modelId: 'demo' },
    { system: 'role', optional }, tools);
  assert.match(wire(render('value', [tool])), /value/);
  assert.equal(wire(render('x'.repeat(2100), [tool])), 'question');
  assert.match(wire(render('x'.repeat(2100), [])), /xxx/);
  assert.equal(wire(render('"'.repeat(1200), [tool])), 'question');
  assert.equal(wire(render('', [{ ...tool, description: '字'.repeat(1400) }])), 'question');
});

const tray = text => `<---VCP记忆思维区Start--->${text}<---VCP记忆思维区End--->`;
const snapshot = options => createPrompt(options).snapshot(new AbortController().signal);

test('nested role and TVS templates: one clock and one lazy read per name per run', async () => {
  const reads = [];
  let clocks = 0, weather = 0;
  const literal = '{{DoNotRead}}' + tray('x');
  const files = { 助手: 'A{{VarRules}}{{VarRules}}' + tray('{{TarSysPrompt}}'), VarRules: 'B' };
  const prompt = createPrompt({ system: '{{助手}}' + tray('{{Weather}}'),
    variables: { TarSysPrompt: '{{Date}} {{Today}} {{Time}} {{Weather}}' },
    now() { clocks++; return new Date('2026-12-26T16:02:03Z'); },
    resources: { signal: new AbortController().signal, async read(name) { reads.push(name); return files[name]; } },
    data: { Weather: async () => { weather++; return literal; }, Unused() { throw Error('unused'); } },
  });
  const run = () => prompt.snapshot(new AbortController().signal);
  const first = await run();
  assert.deepEqual(first, { system: 'ABB', tail: `2026/12/27 星期日 00:02:03 ${literal}\n${literal}` });
  assert.ok(Object.isFrozen(first));
  assert.deepEqual(reads, ['助手', 'VarRules']);
  assert.equal(clocks, 1);
  assert.equal(weather, 1);
  files.VarRules = 'C';
  assert.equal((await run()).system, 'ACC');
  assert.equal(clocks, 2);
  assert.equal(weather, 2);
});

test('no eager reads, no implicit tray, static registration copied at setup', async () => {
  let calls = 0;
  const variables = { VarText: 'fixed' };
  const p = createPrompt({ system: '{{VarText}}', variables, now: () => calls++, data: { Unused: () => calls++ } });
  variables.VarText = 'changed';
  assert.deepEqual(await p.snapshot(new AbortController().signal), { system: 'fixed', tail: '' });
  assert.equal(calls, 0);
  assert.equal((await snapshot({ system: 'at {{Time}}', timeZone: 'UTC', now: () => new Date(0) })).system, 'at 00:00:00');
});

test('unbalanced, nested and cross-source trays fail; data never becomes a system instruction', async () => {
  for (const system of ['x' + tray(tray('y')), 'x<---VCP记忆思维区End--->', '{{bad/path}}',
    'x<---VCP记忆思维区Start--->{{Close}}', 'x{{Weather}}', 'x' + tray('{{Weather}}') + '{{Weather}}']) {
    await assert.rejects(snapshot({ system, variables: { Close: '<---VCP记忆思维区End--->' },
      data: { Weather: () => 'text' } }), { message: 'INVALID_PROMPT' });
  }
  await assert.rejects(snapshot({ system: '{{unknown}}' }), { message: 'PROMPT_UNAVAILABLE' });
  await assert.rejects(snapshot({ system: 'x' + tray('{{Weather}}'), data: { Weather() { throw Error('PRIVATE'); } } }),
    { message: 'PROMPT_UNAVAILABLE' });
});

test('cycle, depth, repeated empty expansions and byte amplification are bounded', async () => {
  await assert.rejects(snapshot({ system: '{{A}}', variables: { A: '{{B}}', B: '{{A}}' } }), /PROMPT_CYCLE/);
  const chain = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i, `{{${i + 1}}}`]));
  for (const options of [{ system: '{{0}}', variables: chain },
    { system: 'x' + '{{A}}'.repeat(257), variables: { A: '' } },
    { system: '{{A}}{{A}}', variables: { A: '字'.repeat(24000) } }]) {
    await assert.rejects(snapshot(options), /PROMPT_LIMIT/);
  }
});

test('two parallel runs share no value cache; one cancellation cannot discard the other', async () => {
  const a = new AbortController(), b = new AbortController();
  let calls = 0;
  const prompt = createPrompt({ system: 'x' + tray('{{D}}{{D}}'), data: {
    D: () => ++calls === 1 ? new Promise(() => {}) : 'two',
  } });
  const first = prompt.snapshot(a.signal);
  const second = prompt.snapshot(b.signal);
  a.abort('PRIVATE');
  await assert.rejects(first, { message: 'ABORTED' });
  assert.equal((await second).tail, 'twotwo');
  assert.equal(calls, 2);
});

test('revocation discards late reads and rejects subsequent runs', async () => {
  const lifetime = new AbortController(), pending = Promise.withResolvers();
  let calls = 0;
  const p = createPrompt({ system: '{{Role}}{{Rules}}', resources: {
    signal: lifetime.signal, read() { calls++; return pending.promise; },
  } });
  const run = () => p.snapshot(new AbortController().signal);
  const result = run();
  lifetime.abort('PRIVATE');
  pending.resolve('ignored');
  await assert.rejects(result, { message: 'FORBIDDEN' });
  await assert.rejects(run(), { message: 'FORBIDDEN' });
  assert.equal(calls, 1);
});

test('hung provider hits the snapshot deadline even when it ignores abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = snapshot({ system: 'A' + tray('{{D}}'), data: { D: () => new Promise(() => {}) } });
  t.mock.timers.tick(3001);
  await assert.rejects(run, { message: 'PROMPT_TIMEOUT' });
});
