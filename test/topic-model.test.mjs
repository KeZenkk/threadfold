import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createTopicModel } from '../desktop/topic-model.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHistory } from '../runtime/history.mjs';
import { createSession } from '../runtime/session.mjs';

const offline = { modelId: null, online: false, usage: null };
const usage = { prompt_tokens: 23, completion_tokens: 2,
  prompt_tokens_details: { cached_tokens: 0, cache_creation_tokens: 5 } };
const frame = (content, finish_reason, usage) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { content }, finish_reason }], usage,
}) + '\n\n';
const done = 'data: [DONE]\n\n';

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

function input(user, delta = () => {}) {
  const runId = randomUUID();
  return { runId, delta, signal: AbortSignal.timeout(4000), history: { turns: [{ runId, user, status: 'pending' }] } };
}

test('same model ID at two services never crosses grants', async t => {
  const reply = res => res.end(frame('answer', 'stop') + done);
  const a = await loopback(t, reply);
  const b = await loopback(t, reply);
  const one = a.profile('same'), two = b.profile('same');
  const topic = createTopicModel(() => {});
  const turns = [];
  async function ask(text) {
    const request = input(text);
    request.history.turns.unshift(...turns);
    const assistant = await topic.execute(request);
    turns.push({ runId: request.runId, user: text, assistant, status: 'completed' });
  }
  topic.activate(one);
  await ask('A only');
  topic.activate(two);
  await ask('B only');
  assert.deepEqual(b.requests[0].messages.slice(1).map(x => x.content), ['B only']);
  assert.equal(topic.configs().length, 2);
  assert(topic.select({ provider: one.config.baseUrl, modelId: 'same', reasoningEffort: 'medium' }));
  await ask('back to A');
  assert.deepEqual(a.requests[1].messages.slice(1).map(x => x.content), ['A only', 'answer', 'back to A']);
  assert.equal(a.requests[1].reasoning_effort, 'medium');
  topic.revoke();
  for (const p of [one, two]) assert.throws(() => p.authorize(p.config.baseUrl + '/chat/completions'), /FORBIDDEN/);
});

test('one session switches from offline to a fresh authorized history and back', { timeout: 10000 }, async t => {
  const { requests, profile } = await loopback(t, (res, index) => {
    res.end(frame(`answer-${index}`, index === 2 ? 'length' : 'stop') + done);
  });
  const events = [];
  const topic = createTopicModel(s => events.push(s));
  const root = await mkdtemp(join(tmpdir(), 'fold-topic-model-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const history = await openHistory(join(root, 'topic'));
  const session = createSession(history, undefined, topic.execute);
  t.after(() => session.close());
  async function send(user) {
    const ack = await session.send({ requestId: randomUUID(), user, revision: history.revision });
    assert.equal(ack.status, 'pending');
    await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 4000 });
    return history.read().turns.at(-1);
  }

  assert.deepEqual(topic.state(), offline);
  assert.equal((await send('local')).assistant, '离线回声 · local');
  assert.deepEqual(events, []);
  const first = profile('one');
  const lifetime = new AbortController();
  const resources = { signal: lifetime.signal, read: async () => 'private-role', revoke: () => lifetime.abort() };
  topic.activate(first, createPrompt({ system: '{{role}}', resources }), resources);
  assert.equal((await send('first')).assistant, 'answer-1');
  assert.equal((await send('failed')).status, 'failed');
  assert.equal((await send('next')).assistant, 'answer-3');
  assert.deepEqual(requests[0].messages, [
    { role: 'system', content: 'private-role' }, { role: 'user', content: 'first' },
  ]);
  assert.deepEqual(requests[2].messages, [...requests[0].messages,
    { role: 'assistant', content: 'answer-1' }, { role: 'user', content: 'next' }]);

  const second = profile('two');
  topic.activate(second);
  assert.equal(lifetime.signal.aborted, true);
  assert.throws(() => first.authorize(first.config.baseUrl + '/chat/completions'), /FORBIDDEN/);
  assert.equal((await send('fresh')).assistant, 'answer-4');
  assert.equal(requests[3].model, 'two');
  assert.deepEqual(requests[3].messages.map(m => m.content), ['You are a helpful assistant.', 'fresh']);
  assert.ok(requests.every(body => !Object.hasOwn(body, 'tools')));
  topic.revoke();
  assert.throws(() => second.authorize(second.config.baseUrl + '/chat/completions'), /FORBIDDEN/);
  assert.equal((await send('again')).assistant, '离线回声 · again');
  assert.equal(requests.length, 4);
  assert.deepEqual(events, [{ modelId: 'one', online: true, usage: null }, { modelId: 'two', online: true, usage: null }, offline]);
});

test('publish only changed usage, preserving zero and clearing missing counts and renewed grants', async t => {
  const samples = [usage, usage, { prompt_tokens: 9 }, undefined, usage];
  const { profile } = await loopback(t, (res, index) => {
    res.end(frame('ok', 'stop') + `data: ${JSON.stringify({ choices: [], usage: samples[index - 1] })}\n\n` + done);
  });
  const events = [];
  const topic = createTopicModel(s => events.push(s));
  const empty = { modelId: 'same', online: true, usage: null };
  const known = { modelId: 'same', online: true, usage: { input: 23, output: 2, cacheRead: 0, cacheWrite: 5 } };
  topic.activate(profile('same'));
  for (const i of samples.keys()) assert.equal(await topic.execute(input(`question-${i}`)), 'ok');
  assert.deepEqual(topic.state(), known);
  topic.activate(profile('same'));
  assert.deepEqual(topic.state(), empty);
  topic.revoke();
  assert.deepEqual(events, [empty, known,
    { modelId: 'same', online: true, usage: { input: 9, output: null, cacheRead: null, cacheWrite: null } },
    empty, known, empty, offline]);
});

for (const action of ['switch', 'revoke']) {
  test(`${action} aborts a live stream and drops its late usage`, { timeout: 6000 }, async t => {
    const { profile } = await loopback(t, res => res.write(frame('first', null, usage) + frame('late', null)));
    const events = [];
    const topic = createTopicModel(s => events.push(s));
    const old = profile('old');
    topic.activate(old);
    const chunks = [];
    const result = topic.execute(input('question', chunk => {
      chunks.push(chunk);
      if (action === 'revoke') topic.revoke();
      else topic.activate(profile('new'));
    }));
    await assert.rejects(result, /ABORTED/);
    assert.deepEqual(chunks, ['first']);
    assert.throws(() => old.authorize(old.config.baseUrl + '/chat/completions'), /FORBIDDEN/);
    const expected = action === 'revoke' ? offline : { modelId: 'new', online: true, usage: null };
    assert.deepEqual(topic.state(), expected);
    assert.deepEqual(events, [{ modelId: 'old', online: true, usage: null }, expected]);
    topic.revoke();
  });
}

test('revoking during the final meter report prevents a completed reply from escaping', async t => {
  const { profile } = await loopback(t, res => res.end(frame('late', 'stop', usage) + done));
  const topic = createTopicModel(s => { if (s.usage) topic.revoke(); });
  topic.activate(profile('old'));
  await assert.rejects(topic.execute(input('question')), { name: 'AbortError' });
  assert.deepEqual(topic.state(), offline);
});

import { localMemory } from '../desktop/local-memory.mjs';

const note = { name: 'sample.md', reader: { name: 'read_note', description: 'Read a note',
  parameters: { type: 'object', properties: {}, additionalProperties: false }, read: () => 'TOOL_ONLY' } };

test('one topic, two independent sources: continuation, ephemeral recall and whole-run usage', async t => {
  const call = { index: 0, id: 'note-1', type: 'function', function: { name: 'read_note', arguments: '{}' } };
  const { requests, profile } = await loopback(t, (res, i) => {
    if (i === 1) {
      const delta = { reasoning_content: 'HOP_ONLY', tool_calls: [call] };
      res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }], usage }) + '\n\n' + done);
    } else res.end(frame('answer', 'stop', { prompt_tokens: 31, completion_tokens: 5, prompt_cache_hit_tokens: 7 }) + done);
  });
  const topic = createTopicModel(() => {});
  topic.activate(profile('one'), createPrompt({ system: 'stable' }));
  const stale = topic.identity;
  topic.setSource(stale, 'tools', note);
  assert.throws(() => topic.setSource(stale, 'tools', null), /FORBIDDEN/);
  topic.setSource(topic.identity, 'memory', { recall: localMemory('private.md', 'whale MEMORY_ONLY\nother OMIT') });
  const first = input('whale');
  assert.equal(await topic.execute(first), 'answer');
  assert.deepEqual(topic.state().usage, { requests: 2, reads: 1, input: 54, output: 7, cacheRead: 7, cacheWrite: null });
  assert.deepEqual(topic.sources(), { tools: 'sample.md', memory: { name: 'private.md', lines: [1] } });
  assert.equal(requests[0].messages[0].content, 'stable');
  assert.match(requests[0].messages.at(-1).content, /MEMORY_ONLY/);
  assert.doesNotMatch(JSON.stringify(requests), /private.md|OMIT/);
  assert.equal(requests[1].messages.at(-2).reasoning_content, 'HOP_ONLY');
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /TOOL_ONLY/);
  topic.setSource(topic.identity, 'memory', null);
  const second = input('whale again');
  second.history.turns.unshift({ ...first.history.turns[0], status: 'completed', assistant: 'answer' });
  await topic.execute(second);
  assert.equal(requests[2].tools[0].function.name, 'read_note');
  assert.deepEqual(requests[2].messages.map(m => m.content), ['stable', 'whale', 'answer', 'whale again']);
  assert.doesNotMatch(JSON.stringify(requests[2]), /HOP_ONLY|MEMORY_ONLY|TOOL_ONLY/);
  topic.setSource(topic.identity, 'tools', null);
  await topic.execute(input('clean'));
  assert.equal(requests[3].tools, undefined);
  topic.revoke();
});

test('removing a reader interrupts an active stream without revoking the model or memory', async t => {
  const { profile } = await loopback(t, res => res.write(frame('first', null) + frame('late', null)));
  const topic = createTopicModel(() => {});
  topic.activate(profile('one'));
  topic.setSource(topic.identity, 'memory', { recall: localMemory('memo.md', 'whale text') });
  topic.setSource(topic.identity, 'tools', note);
  const chunks = [];
  await assert.rejects(topic.execute(input('whale', chunk => {
    chunks.push(chunk);
    topic.setSource(topic.identity, 'tools', null);
  })), /ABORTED/);
  assert.deepEqual(chunks, ['first']);
  assert.equal(topic.state().online, true);
  assert.deepEqual(topic.sources(), { tools: null, memory: { name: 'memo.md', lines: [1] } });
  topic.revoke();
  assert.deepEqual(topic.sources(), { tools: null, memory: null });
});
