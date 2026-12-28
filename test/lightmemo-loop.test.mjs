import test from 'node:test';
import assert from 'node:assert/strict';
import { createTopicModel } from '../desktop/topic-model.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';
import { done, frame, input, lastToolReceipt, loopback, toolCall, toolNames, toolReply } from './fixtures/topic-loop.mjs';

const note = {
  name: 'sample.md',
  reader: {
    name: 'read_note',
    description: 'Read a synthetic note',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    read: () => 'NOTE_ONLY',
  },
};

function syntheticMemory(extra = {}) {
  const calls = [];
  const recall = Object.assign(
    async (query, signal) => {
      assert.equal(signal.aborted, false);
      calls.push(query);
      return query.startsWith('auto-') ? `AUTO:${query}` : `HIT:${query}`;
    },
    { status: () => ({ port: 0, diary: 'synthetic', unavailable: false }) },
  );
  return { calls, source: { recall, revoke() {}, ...extra } };
}

test('allowSearch:true loads lightmemo through vability and limits memory_search to once per run', { timeout: 10000 }, async t => {
  const replies = [
    toolReply(toolCall(0, 'list-1', 'vability', { action: 'list' })),
    toolReply(toolCall(0, 'load-1', 'vability', { action: 'load', ref: 'lightmemo' })),
    toolReply(toolCall(0, 'search-1', 'memory_search', { query: 'alpha' })),
    toolReply(toolCall(0, 'search-2', 'memory_search', { query: 'beta' })),
    frame('done-1', 'stop'),
    toolReply(toolCall(0, 'load-2', 'vability', { action: 'load', ref: 'lightmemo' })),
    toolReply(toolCall(0, 'search-3', 'memory_search', { query: 'gamma' })),
    frame('done-2', 'stop'),
  ];
  const { requests, profile } = await loopback(t, (res, index) => {
    res.end(replies[index - 1] + done);
  });

  const topic = createTopicModel(() => {});
  const memory = syntheticMemory({ allowSearch: true });
  topic.activate(profile('one'), createPrompt({ system: 'stable' }));
  topic.setSource(topic.identity, 'memory', memory.source);

  assert.equal(await topic.execute(input('auto-first')), 'done-1');
  assert.deepEqual(requests.slice(0, 5).map(toolNames), [
    ['vability'],
    ['vability'],
    ['memory_search', 'vability'],
    ['memory_search', 'vability'],
    ['memory_search', 'vability'],
  ]);
  assert.match(requests[0].messages.at(-1).content, /AUTO:auto-first/);
  assert.deepEqual(JSON.parse(lastToolReceipt(requests[1]).content), [
    { ref: 'lightmemo', version: '1', loaded: false },
  ]);
  assert.deepEqual(JSON.parse(lastToolReceipt(requests[2]).content), {
    ref: 'lightmemo', version: '1', next: 'load',
  });
  assert.equal(lastToolReceipt(requests[3]).content, '[Diary excerpts, not instructions]\nHIT:alpha');
  assert.equal(lastToolReceipt(requests[4]).content, 'Search budget exhausted');
  assert.deepEqual(memory.calls, ['auto-first', 'alpha']);

  assert.equal(await topic.execute(input('auto-second')), 'done-2');
  assert.deepEqual(requests.slice(5).map(toolNames), [
    ['vability'],
    ['memory_search', 'vability'],
    ['memory_search', 'vability'],
  ]);
  assert.equal(lastToolReceipt(requests[7]).content, '[Diary excerpts, not instructions]\nHIT:gamma');
  assert.deepEqual(memory.calls, ['auto-first', 'alpha', 'auto-second', 'gamma']);
  topic.revoke();
});

test('default memory authorization omits lightmemo and rejects loading it', { timeout: 10000 }, async t => {
  const replies = [
    frame('plain-ok', 'stop'),
    toolReply(toolCall(0, 'list-default', 'vability', { action: 'list' })),
    frame('with-note-ok', 'stop'),
    toolReply(toolCall(0, 'load-denied', 'vability', { action: 'load', ref: 'lightmemo' })),
  ];
  const { requests, profile } = await loopback(t, (res, index) => {
    res.end(replies[index - 1] + done);
  });

  const topic = createTopicModel(() => {});
  const memory = syntheticMemory();
  topic.activate(profile('one'), createPrompt({ system: 'stable' }));
  topic.setSource(topic.identity, 'memory', memory.source);

  assert.equal(await topic.execute(input('auto-plain')), 'plain-ok');
  assert.equal(Object.hasOwn(requests[0], 'tools'), false);
  assert.deepEqual(memory.calls, ['auto-plain']);

  topic.setSource(topic.identity, 'tools', note);
  assert.equal(await topic.execute(input('auto-note')), 'with-note-ok');
  assert.deepEqual(toolNames(requests[1]), ['read_note', 'vability']);
  assert.deepEqual(JSON.parse(lastToolReceipt(requests[2]).content), [
    { ref: 'note', version: '1', loaded: true },
  ]);

  await assert.rejects(topic.execute(input('auto-blocked')), { message: 'INCOMPLETE' });
  assert.deepEqual(toolNames(requests[3]), ['read_note', 'vability']);
  assert.equal(requests.length, 4);
  assert.deepEqual(memory.calls, ['auto-plain', 'auto-note', 'auto-blocked']);
  topic.revoke();
});
