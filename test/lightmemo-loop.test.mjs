import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createTopicModel } from '../desktop/topic-model.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';

const frame = (content, finish_reason) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { content }, finish_reason }],
}) + '\n\n';
const toolCall = (index, id, name, args) => ({
  index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});
const toolReply = (...tool_calls) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }],
}) + '\n\n';
const done = 'data: [DONE]\n\n';
const toolNames = req => req.tools.map(tool => tool.function.name).sort();
const lastToolReceipt = req => req.messages.filter(m => m.role === 'tool').at(-1);

const note = {
  name: 'sample.md',
  reader: {
    name: 'read_note',
    description: 'Read a synthetic note',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    read: () => 'NOTE_ONLY',
  },
};

async function loopback(t, reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    reply(res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const profile = modelId => createModelProfile({ baseUrl, modelId, contextWindow: 4096, maxTokens: 64 }, 'test-only');
  return { requests, profile };
}

function input(user) {
  const runId = randomUUID();
  return { runId, delta: () => {}, signal: AbortSignal.timeout(4000), history: { turns: [{ runId, user, status: 'pending' }] } };
}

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
