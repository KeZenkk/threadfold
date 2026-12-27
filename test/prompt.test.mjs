import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrompt } from '../runtime/prompt/template.mjs';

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
