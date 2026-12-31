import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTopicModel } from '../desktop/topic-model.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHistory } from '../runtime/history.mjs';
import { createSession } from '../runtime/session.mjs';
import { done, frame, input, loopback } from './fixtures/topic-loop.mjs';

const offline = { modelId: null, online: false, usage: null };
const usage = { prompt_tokens: 23, completion_tokens: 2,
  prompt_tokens_details: { cached_tokens: 0, cache_creation_tokens: 5 } };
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
  const session = createSession(history, undefined, topic);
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
  topic.select(false);
  assert.equal((await send('offline gap')).assistant, '离线回声 · offline gap');
  topic.select(true);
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
  assert.deepEqual(events, [...[true, false, true].map(online => ({ modelId: 'one', online, usage: null })),
    { modelId: 'two', online: true, usage: null }, offline]);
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

test('one recall across two tool batches and a save retry, no transient data in history', async t => {
  const { requests, profile } = await loopback(t, (res, i) => {
    if (i > 2) return res.end(frame('answer', 'stop') + done);
    const call = { index: 0, id: 'read-' + i, type: 'function', function: { name: 'read_note', arguments: '{}' } };
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] },
      finish_reason: 'tool_calls' }] }) + '\n\n' + done);
  });
  const root = await mkdtemp(join(tmpdir(), 'fold-recall-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(root, 'topic');
  const history = await openHistory(dir);
  t.mock.method(history, 'finish', async () => { throw new Error('no space'); }, { times: 1 });
  const topic = createTopicModel(() => {});
  const read = t.mock.fn(note.reader.read);
  const recall = t.mock.fn(async user => user === 'whale' ? 'TEMP_ONLY {{Time}}' : '');
  topic.activate(profile('one'));
  topic.setSource(topic.identity, 'tools', { ...note, reader: { ...note.reader, read } });
  topic.setSource(topic.identity, 'memory', { recall });
  const session = createSession(history, undefined, topic, 4000);
  t.after(() => session.close());
  const send = user => session.send({ requestId: randomUUID(), revision: history.revision, user });
  const ack = await send('whale');
  await t.waitFor(() => assert.equal(session.snapshot().live?.phase, 'unsaved'));
  assert.deepEqual(await send('blocked'), { error: 'UNSAVED' });
  assert.equal(await session.retry(ack.runId), true);
  assert.deepEqual([requests.length, read.mock.callCount(), recall.mock.callCount()], [3, 2, 1]);
  for (const { messages } of requests) {
    const users = messages.filter(row => row.role === 'user');
    assert.equal(users.length, 1);
    assert.match(users[0].content, /^whale[\s\S]*TEMP_ONLY \{\{Time\}\}/);
    assert.equal(JSON.stringify(messages).split('TEMP_ONLY').length, 2);
  }
  await send('next');
  await t.waitFor(() => assert.equal(session.activeRunId, undefined));
  assert.deepEqual(requests[3].messages.slice(1).map(row => row.content), ['whale', 'answer', 'next']);
  const disk = (await openHistory(dir)).read();
  assert.deepEqual(disk.turns.map(row => row.user), ['whale', 'next']);
  assert.doesNotMatch(JSON.stringify([disk, requests[3]]), /TEMP_ONLY|TOOL_ONLY/);
  recall.mock.mockImplementation(async () => 'FRESH_ONLY');
  await send('whale');
  await t.waitFor(() => assert.equal(session.activeRunId, undefined));
  assert.equal(recall.mock.callCount(), 3);
  const repeated = requests[4].messages.filter(row => row.role === 'user');
  assert.deepEqual(repeated.slice(0, -1).map(row => row.content), ['whale', 'next']);
  assert.match(repeated.at(-1).content, /^whale[\s\S]*FRESH_ONLY/);
  assert.doesNotMatch(JSON.stringify(requests[4]), /TEMP_ONLY|TOOL_ONLY/);
});

test('a new source generation cannot take over a starting run or send late recall', { timeout: 6000 }, async t => {
  const { requests, profile } = await loopback(t, res => res.end(frame('unexpected', 'stop') + done));
  const topic = createTopicModel(() => {});
  const root = await mkdtemp(join(tmpdir(), 'fold-rebind-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const history = await openHistory(join(root, 'topic'));
  const session = createSession(history, undefined, topic);
  t.after(() => session.close());
  topic.activate(profile('one'));
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const recall = t.mock.fn(async (_user, signal) => { started.resolve(signal); return gate.promise; });
  const send = () => session.send({ revision: history.revision, requestId: randomUUID(), user: 'hello' });
  const first = send();
  topic.setSource(topic.identity, 'memory', { recall });
  await first;
  await t.waitFor(() => assert.equal(session.activeRunId, undefined));
  assert.equal(recall.mock.callCount(), 0);
  await send();
  const signal = await started.promise;
  topic.setSource(topic.identity, 'memory', null);
  assert.equal(signal.aborted, true);
  await t.waitFor(() => assert.equal(session.activeRunId, undefined));
  gate.resolve('late');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 0);
  assert.deepEqual(history.read().turns.map(row => row.status), ['cancelled', 'cancelled']);
});

test('optional memory yields to tool space, mandatory data of the same size is sent', async t => {
  const { requests, profile } = await loopback(t, res => res.end(frame('ok', 'stop') + done));
  const topic = createTopicModel(() => {});
  const data = '海'.repeat(4200);
  topic.activate(profile('one'));
  topic.setSource(topic.identity, 'tools', note);
  topic.setSource(topic.identity, 'memory', { recall: () => data });
  const turn = input('original');
  assert.equal(await topic.execute(turn), 'ok');
  assert.equal(requests[0].messages.at(-1).content, 'original');
  topic.activate(profile('two'), { snapshot: () => ({ tail: data }) });
  topic.setSource(topic.identity, 'tools', note);
  assert.equal(await topic.execute(turn), 'ok');
  assert.ok(requests[1].messages.at(-1).content.includes(data));
  assert.equal(turn.history.turns[0].user, 'original');
  assert.equal(requests.length, 2);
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

test('changing model preserves reader access and the original revocation lifetime', async t => {
  const call = { index: 0, id: 'switched', type: 'function', function: { name: 'read_note', arguments: '{}' } };
  const { profile, requests } = await loopback(t, (res, i) => res.end(i === 1 ?
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] }) + '\n\n' + done : frame('ok', 'stop') + done));
  const { baseUrl } = profile('one').config;
  const original = createModelProfile({ baseUrl, modelId: 'one', modelIds: ['one', 'two'], contextWindow: 4096 }, 'test-only');
  const topic = createTopicModel(() => {});
  t.after(() => topic.revoke());
  topic.activate(original);
  topic.setSource(topic.identity, 'tools', note);
  const old = topic.identity;
  assert(topic.select({ provider: baseUrl, modelId: 'two', reasoningEffort: null }));
  assert(old.aborted);
  assert.equal(await topic.execute(input('go')), 'ok');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].model, 'two');
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /TOOL_ONLY/);
  original.revoke();
  await assert.rejects(topic.execute(input('stop')));
  assert.equal(requests.length, 2);
});

test('topic isolation also retires dormant providers, their questions and their readers', async t => {
  const answer = res => res.end(frame('answer', 'stop') + done);
  const a = await loopback(t, answer), b = await loopback(t, answer);
  const topic = createTopicModel(() => {});
  t.after(() => topic.revoke());
  const one = a.profile('one');
  topic.activate(one);
  topic.setSource(topic.identity, 'tools', note);
  const old = input('old-question');
  await topic.execute(old);
  topic.activate(b.profile('two'));
  topic.forget(topic.identity);
  if (!topic.hasGrant(one.config.baseUrl)) topic.activate(a.profile('one'));
  assert(topic.select({ provider: one.config.baseUrl, modelId: 'one', reasoningEffort: null }));
  const next = input('new-question');
  next.history.turns.unshift({ ...old.history.turns[0], status: 'completed', assistant: 'answer' });
  await topic.execute(next);
  assert.deepEqual(a.requests[1].messages.slice(1).map(x => x.content), ['new-question']);
  assert.equal(a.requests[1].tools, undefined);
});

test('topic isolation releases local materials and memory together, retaining only the role', async t => {
  const { requests, profile } = await loopback(t, res => res.end(frame('ok', 'stop') + done));
  const topic = createTopicModel(() => {});
  t.after(() => topic.revoke());
  const grant = new AbortController();
  const memory = new AbortController();
  topic.activate(profile('one'), { signal: grant.signal, snapshot: () => ({ system: 'custom', optional: 'local-hit' }) },
    { revoke: () => grant.abort() }, [note.reader]);
  topic.setSource(topic.identity, 'memory', { recall: () => 'memory-hit', revoke: () => memory.abort() });
  await topic.execute(input('before'));
  assert.match(requests[0].messages.at(-1).content, /local-hit.*memory-hit/s);
  assert.equal(requests[0].tools[0].function.name, note.reader.name);
  topic.forget(topic.identity, createPrompt({ system: 'role-only' }));
  assert(grant.signal.aborted && memory.signal.aborted);
  await topic.execute(input('after'));
  assert.equal(requests[1].tools, undefined);
  assert.deepEqual(requests[1].messages.map(row => row.content), ['role-only', 'after']);
});

for (const allow of [true, false]) test(`web-search: dynamic registration, approval=${allow}, unload`, async t => {
  const { webSearch } = await import('../desktop/web-search.mjs');
  const decisions = [], sent = [];
  const reader = webSearch({ key: 'fake-brave-token', approve: async q => { decisions.push(q); return allow; },
    request: async url => {
      sent.push(new URL(url).searchParams.get('q'));
      return Response.json({ web: { results: [{ title: 'fixture-hit', url: 'https://example.org/' }] } });
    } });
  const { requests, profile } = await loopback(t, (res, i) => {
    if (i > 3) return res.end(frame('ok', 'stop') + done);
    const name = i === 2 ? 'web_search' : 'vability';
    const args = i === 2 ? { query: '公开资料' } : { action: i === 1 ? 'load' : 'unload', ref: 'web-search' };
    const call = { index: 0, id: `call_${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] }) + '\n\n' + done);
  });
  const topic = createTopicModel(() => {}, [{ id: 'web-search', version: '1', manual: reader.description, readers: [reader] }]);
  topic.activate(profile('fixture'));
  assert.equal(await topic.execute(input('search')), 'ok');
  assert.deepEqual(requests.map(r => r.tools.some(x => x.function.name === 'web_search')), [false, true, true, false]);
  assert.deepEqual(decisions, ['公开资料']);
  assert.deepEqual(sent, allow ? ['公开资料'] : []);
  const receipt = requests[2].messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_2');
  assert.match(receipt.content, allow ? /fixture-hit/ : /Search declined/);
  assert.doesNotMatch(JSON.stringify(requests), /fake-brave-token/);
});
