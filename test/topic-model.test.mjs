import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createTopicModel } from '../desktop/topic-model.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';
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

test('one session switches from offline to a fresh authorized suffix and back', { timeout: 10000 }, async t => {
  const { requests, profile } = await loopback(t, (res, index) => {
    res.end(frame(`answer-${index}`, index === 2 ? 'length' : 'stop') + done);
  });
  const events = [];
  const topic = createTopicModel(s => events.push(s));
  const turns = [];
  const history = {
    revision: 0,
    read() { return { turns, revision: this.revision }; },
    async begin({ user, requestId }, runId) {
      turns.push({ user, requestId, runId, status: 'pending' });
      this.revision++;
    },
    async finish(runId, revision, status, assistant) {
      Object.assign(turns.at(-1), { status, assistant });
      this.revision++;
    },
  };
  const session = createSession(history, undefined, topic.execute);
  t.after(() => session.close());
  async function send(user) {
    const ack = await session.send({ requestId: randomUUID(), user, revision: history.revision });
    assert.equal(ack.status, 'pending');
    await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 4000 });
    return turns.at(-1);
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
