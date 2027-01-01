import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCacheStats, readUsage } from '../runtime/request-meter.mjs';

test('empty cacheStats returns nulls and empty samples (never 0)', () => {
  const c = createCacheStats(10);
  assert.deepEqual(c.stats(), {
    percent: null,
    lastPercent: null,
    read: null,
    input: null,
    write: null,
    samples: [],
  });
});

test('token-weighted percent, explicit zero vs missing null, and streaming snapshot overwrite', () => {
  const c = createCacheStats(10);

  // Request 1: multiple streaming usage snapshots replace each other (no double counting)
  c.begin();
  c.record(readUsage({ prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 100, cache_creation_tokens: 50 } }));
  c.record(readUsage({ prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 900, cache_creation_tokens: 100 } }));
  c.finish();

  // Request 2: explicit 0 cached tokens MUST count as 0
  c.begin();
  c.record(readUsage({ prompt_tokens: 9000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } }));
  c.finish();

  // Weighted: 900 / (1000 + 9000) = 9% (not unweighted mean 45%)
  assert.deepEqual(c.stats(), {
    percent: 9,
    lastPercent: 0,
    read: 0,
    input: 9000,
    write: null,
    samples: [90, 0],
  });

  // Request 3: upstream omits cacheRead -> null, excluded from samples and weighted ratio
  c.begin();
  c.record(readUsage({ prompt_tokens: 5000, completion_tokens: 10 }));
  c.finish();

  assert.deepEqual(c.stats(), {
    percent: 9,
    lastPercent: null,
    read: null,
    input: 5000,
    write: null,
    samples: [90, 0],
  });
});

test('missing usage frame emits null slot while keeping prior valid samples', () => {
  const c = createCacheStats(10);
  c.begin();
  c.record(readUsage({ prompt_tokens: 100, prompt_cache_hit_tokens: 80, prompt_tokens_details: { cache_creation_tokens: 20 } }));
  c.finish();
  assert.equal(c.stats().lastPercent, 80);

  c.begin();
  c.finish();
  assert.deepEqual(c.stats(), {
    percent: 80,
    lastPercent: null,
    read: null,
    input: null,
    write: null,
    samples: [80],
  });
});

test('rolling window retains only the most recent 10 requests', () => {
  const c = createCacheStats(10);
  c.begin();
  c.record(readUsage({ prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 0 } }));
  c.finish();

  for (let i = 0; i < 10; i++) {
    c.begin();
    c.record(readUsage({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 50 } }));
    c.finish();
  }
  assert.deepEqual(c.stats(), {
    percent: 50,
    lastPercent: 50,
    read: 50,
    input: 100,
    write: null,
    samples: [50, 50, 50, 50, 50, 50, 50, 50, 50, 50],
  });
});

test('conflicting cached_tokens and prompt_cache_hit_tokens become null (never double-counted)', () => {
  const c = createCacheStats(10);
  c.begin();
  c.record(readUsage({
    prompt_tokens: 100,
    prompt_cache_hit_tokens: 60,
    prompt_tokens_details: { cached_tokens: 40 },
  }));
  c.finish();
  assert.deepEqual(c.stats(), {
    percent: null,
    lastPercent: null,
    read: null,
    input: 100,
    write: null,
    samples: [],
  });
});

test('separate instances isolate agent/topic/model and clear() resets cleanly', () => {
  const a = createCacheStats(10);
  const b = createCacheStats(10);
  a.begin();
  a.record(readUsage({ prompt_tokens: 400, prompt_tokens_details: { cached_tokens: 300, cache_creation_tokens: 40 } }));
  a.finish();
  b.begin();
  b.record(readUsage({ prompt_tokens: 200 }));
  b.finish();

  assert.equal(a.stats().percent, 75);
  assert.equal(b.stats().percent, null);
  a.clear();
  assert.equal(a.stats().percent, null);
  assert.deepEqual(a.stats().samples, []);
});

test('backend wiring does not touch request body or use prefix similarity', () => {
  const compact = readFileSync(new URL('../runtime/compact.mjs', import.meta.url), 'utf8');
  const agent = readFileSync(new URL('../runtime/agent.mjs', import.meta.url), 'utf8');
  const model = readFileSync(new URL('../model/topic-model.mjs', import.meta.url), 'utf8');
  const chat = readFileSync(new URL('../runtime/chat-provider.mjs', import.meta.url), 'utf8');
  assert.match(compact, /cache\?.begin\(\)/);
  assert.match(compact, /cache\.record\(u\)/);
  assert.match(compact, /cacheStats/);
  assert.match(agent, /resolveCacheStats\(input\.meterScope\)/);
  assert.match(agent, /pressure\?\.finish\?\.\(\)/);
  assert.match(model, /const modelKey = `\$\{profile\.config\.baseUrl\}\\0\$\{profile\.config\.modelId\}`/);
  assert.doesNotMatch(chat, /cacheStats/);
});
