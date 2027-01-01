import test from 'node:test';
import assert from 'node:assert/strict';
import { readUsage, createRequestMeter } from '../modules/fold/runtime/request-meter.mjs';

const missing = { input: null, output: null, cacheRead: null, cacheWrite: null };
const body = (...texts) => JSON.stringify({ messages: texts.map(content => ({ role: 'user', content })) });

test('usage distinguishes absence, explicit zero and provider cache fields', () => {
  assert.deepEqual(readUsage(null), missing);
  assert.deepEqual(readUsage({ prompt_tokens: 10, completion_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0, cache_creation_tokens: 3 } }),
  { input: 10, output: 0, cacheRead: 0, cacheWrite: 3 });
  assert.deepEqual(readUsage({ prompt_tokens: 12, completion_tokens: 5,
    prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 2 }),
  { input: 12, output: 5, cacheRead: 10, cacheWrite: null });
});

test('conflicting or invalid cache counters cannot claim a hit', () => {
  for (const bad of [true, -1, 0.2, '2', '', 2 ** 53, Infinity]) {
    assert.deepEqual(readUsage({ prompt_tokens: bad, completion_tokens: bad, prompt_cache_hit_tokens: 1 }), missing);
  }
  for (const extra of [{ prompt_cache_miss_tokens: 2 }, { prompt_cache_hit_tokens: 11 },
    { prompt_tokens_details: { cached_tokens: 0 } }, { prompt_cache_hit_tokens: '5' }]) {
    assert.equal(readUsage({ prompt_tokens: 10, prompt_cache_hit_tokens: 5, ...extra }).cacheRead, null);
  }
});

test('only completed requests advance a private per-session baseline; samples never contain prompts', () => {
  const samples = [];
  const start = createRequestMeter(sample => samples.push(sample));
  const a = {}, b = {};
  const first = start(a, '1');
  const other = start(b, '2');
  first.request(body('secret', 'old'));
  first.event({ usage: { prompt_tokens: 10, prompt_cache_hit_tokens: 4 } });
  first.event({ usage: { prompt_tokens: 12, completion_tokens: 2 } });
  first.event({ usage: null });
  other.request(body('secret'));
  first.finish('completed');
  first.finish('completed');
  other.finish('completed');
  for (const [scope, text, outcome] of [[a, 'changed', 'failed'], [b, 'secret', 'completed'], [a, 'secret', 'completed']]) {
    const obs = start(scope, 'run');
    obs.request(body(text, 'old', 'new'));
    obs.finish(outcome);
  }
  assert.deepEqual(samples.map(s => s.commonMessages), [null, null, 0, 1, 2]);
  assert.deepEqual(samples[0].usage, { ...missing, input: 12, output: 2 });
  assert.deepEqual(samples[1].usage, missing);
  assert.ok(samples.every(s => Object.isFrozen(s) && Object.isFrozen(s.usage)));
  assert.doesNotMatch(JSON.stringify(samples), /secret|changed|old|new|hash/i);
});

test('no dispatch means no report; observer faults are not propagated', async () => {
  let calls = 0;
  const start = createRequestMeter(() => {
    if (++calls === 1) throw Error('observer');
    return Promise.reject(Error('observer'));
  });
  start({}, 'none').finish('failed');
  for (const status of ['failed', 'completed']) {
    const obs = start({}, 'run');
    obs.request(body('x'));
    obs.finish(status);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
});
