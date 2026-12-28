import test from 'node:test';
import assert from 'node:assert/strict';
import { obj } from '@earendil-works/pi-schema';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chatProvider } from '../runtime/chat-provider.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, readFile, realpath, writeFile } from 'node:fs/promises';
import { openVcpResources } from '../runtime/adapters/vcp-resources.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { project } from '../runtime/context.mjs';
import { projectAbility } from '../runtime/adapters/project.mjs';
import { bindAbilities, createToolRun } from '../runtime/run-tools.mjs';
import { createResponder } from '../runtime/agent.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';
import { agentFiles } from '../runtime/prompt/agent.mjs';
import { createSession } from '../runtime/session.mjs';
import { openHistory } from '../runtime/history.mjs';

const frame = (content, finish_reason = null) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { content }, finish_reason }],
}) + '\n\n';
const context = { messages: [{ role: 'user', content: '你好', timestamp: 1 }] };

async function fixture(t, reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const part of req) body += part;
    requests.push({ url: req.url, method: req.method, headers: req.headers, body: JSON.parse(body) });
    reply(res, requests.length, requests.at(-1).body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const config = { baseUrl, modelId: 'fixture-chat', contextWindow: 4096, maxTokens: 64, temperature: 0 };
  const profile = createModelProfile(config, 'test-only');
  t.after(() => {
    for (const { body } of requests) {
      for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
        assert.equal(Object.hasOwn(body, key), false, `unexpected output cap: ${key}`);
      }
    }
  });
  const provider = chatProvider(profile);
  const start = (signal = AbortSignal.timeout(4000)) => {
    const transport = provider.transport(signal);
    return { stream: transport.stream(provider.model, context), failure: transport.failure };
  };
  return { start, requests, profile };
}

async function drain(stream, reason) {
  const events = [];
  for await (const event of stream) events.push(event);
  const result = await stream.result();
  assert.equal(result.stopReason, reason);
  assert.deepEqual(events.filter(e => ['done', 'error'].includes(e.type)).map(e => e.reason), [reason]);
  return events;
}

test('two 503 responses with SSE bodies fail once and never pollute the next run', async t => {
  const { profile, requests } = await fixture(t, (res, n) => {
    res.writeHead(n <= 2 ? 503 : 200, { 'content-type': 'text/event-stream' });
    res.end(frame(n <= 2 ? 'private-upstream' : 'ok', 'stop') + 'data: [DONE]\n\n');
  });
  const dir = await mkdtemp(join(tmpdir(), 'fold-503-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const history = await openHistory(join(dir, 'topic'));
  const session = createSession(history, undefined, createResponder(profile));
  t.after(() => session.close());
  async function ask(user) {
    assert.ok((await session.send({ requestId: randomUUID(), user, revision: history.revision })).runId);
    await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 4000 });
  }
  await ask('first question');
  assert.equal(requests.length, 2);
  assert.equal(session.snapshot().turns[0].failure, 'HTTP_503');
  assert.doesNotMatch(JSON.stringify(session.snapshot()), /private-upstream/);
  await ask('second question');
  assert.equal(requests.length, 3);
  assert.equal(history.read().turns[1].assistant, 'ok');
  assert.doesNotMatch(JSON.stringify(history.read()), /private-upstream|HTTP_503/);
  assert.doesNotMatch(JSON.stringify(requests[2].body), /private-upstream|first question|HTTP_503/);
});

test('Pi sends a single bound POST; fragmented UTF-8 and SSE settle once', { timeout: 6000 }, async t => {
  const { start, requests } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const bytes = Buffer.from(frame('甲') + frame('乙', 'stop') + 'data: [DONE]\n\n');
    const split = bytes.indexOf('甲') + 1;
    res.write(bytes.subarray(0, split));
    setImmediate(() => res.end(bytes.subarray(split)));
  });
  const { stream } = start();
  const events = await drain(stream, 'stop');
  assert.equal(events.filter(e => e.type === 'text_delta').map(e => e.delta).join(''), '甲乙');
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(req.method, 'POST');
  assert.equal(req.headers.authorization, 'Bearer test-only');
  assert.deepEqual(req.body, { model: 'fixture-chat', stream: true, stream_options: { include_usage: true },
    messages: [{ role: 'user', content: '你好' }], temperature: 0 });
});

test('503 then success: one frozen input, one logical hop, two attempts and one usage', async t => {
  const { profile, requests } = await fixture(t, (res, n) => {
    if (n === 1) return res.writeHead(503, { 'retry-after': '0' }).end('private');
    replyStream(res, frame('ok', 'stop') + 'data: {"choices":[],"usage":{"prompt_tokens":12}}\n\n');
  });
  const reports = [];
  const snapshot = t.mock.fn(() => ({ system: 'role' }));
  assert.equal(await createResponder(profile, { snapshot }, r => reports.push(r))(toolInput()), 'ok');
  assert.equal(snapshot.mock.callCount(), 1);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body, requests[0].body);
  assert.deepEqual(reports.map(r => [r.hop, r.attempts, r.usage.input]), [[1, 2, 12]]);
});

test('503 respects retry policy and preserves final HTTP status', async t => {
  const { profile, requests } = await fixture(t, (res, i) => {
    res.writeHead(i === 5 ? 502 : 503, [null, { 'retry-after': '60' }, { 'retry-after': 'oops' },
      { 'x-should-retry': 'false' }, { 'retry-after': new Date(0).toUTCString() }, {}][i]).end();
  });
  for (const code of [503, 503, 503, 502]) await assert.rejects(createResponder(profile)(toolInput()), { message: 'HTTP_' + code });
  assert.equal(requests.length, 5);
});

for (const revoke of [false, true]) {
  test('interrupt 503 backoff: ' + (revoke ? 'revoke' : 'stop'), { timeout: 2500 }, async t => {
    const { profile, requests } = await fixture(t, res => res.writeHead(503, { 'retry-after': '9' }).end());
    const ctrl = new AbortController();
    const pending = createResponder(profile)(toolInput(ctrl.signal));
    await t.waitFor(() => assert.equal(requests.length, 1));
    await new Promise(resolve => setTimeout(resolve, 80));
    if (revoke) profile.revoke(); else ctrl.abort();
    await assert.rejects(pending, { message: revoke ? 'FORBIDDEN' : 'ABORTED' });
    assert.equal(requests.length, 1);
  });
}

test('never retry a 503 following a tool execution or an uncertain EOF', async t => {
  const { profile, requests } = await fixture(t, (res, i) => {
    if (i === 1) return replyStream(res, packet({ tool_calls: [call('a')] }, 'tool_calls'));
    if (i === 2) return res.writeHead(503).end();
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(frame('partial'));
  });
  const read = t.mock.fn(() => 'result');
  await assert.rejects(createResponder(profile, undefined, undefined, [reader(read)])(toolInput()), /HTTP_503/);
  assert.equal(read.mock.callCount(), 1);
  await assert.rejects(createResponder(profile)(toolInput()), /INCOMPLETE/);
  assert.equal(requests.length, 3);
});

test('stop before headers closes the socket and an ambiguous disconnect never retries', { timeout: 4000 }, async t => {
  const closed = Promise.withResolvers();
  const { profile, requests } = await fixture(t, (res, i) => {
    if (i === 1) res.once('close', closed.resolve);
    else res.destroy();
  });
  const ctrl = new AbortController();
  const run = createResponder(profile);
  const answer = run(toolInput(ctrl.signal));
  await t.waitFor(() => assert.equal(requests.length, 1));
  ctrl.abort();
  await assert.rejects(answer, /ABORTED/);
  await closed.promise;
  await assert.rejects(run(toolInput()), /INCOMPLETE/);
  assert.equal(requests.length, 2);
});

test('SDK header timer retires before real headers; only chat opts out of both Undici waits', async t => {
  const { channel } = await import('node:diagnostics_channel');
  const ch = channel('undici:request:create');
  const samples = [];
  const record = ({ request }) => samples.push([request.headersTimeout, request.bodyTimeout]);
  ch.subscribe(record);
  t.after(() => ch.unsubscribe(record));
  const timer = globalThis.setTimeout;
  let timers = 0;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => timer(fn, ms === 600000 ? (++timers, 15) : ms, ...args));
  const { profile } = await fixture(t, res => timer(() => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame('a'));
    timer(() => res.end(frame('b', 'stop') + 'data: [DONE]\n\n'), 60);
  }, 60));
  assert.equal(await createResponder(profile)(toolInput()), 'ab');
  assert.equal(timers, 1);
  assert.deepEqual(samples, [[0, 0]]);
});

for (const status of [307, 401, 429, 500, 502, 504]) {
  test(`HTTP ${status}: no follow, retries or raw error disclosure`, { timeout: 6000 }, async t => {
    const { start, requests } = await fixture(t, res => {
      res.writeHead(status, { location: '/other', 'retry-after': '0' });
      res.end('DO_NOT_ECHO');
    });
    const { stream, failure } = start();
    const events = await drain(stream, 'error');
    assert.equal(requests.length, 1);
    assert.equal(failure(), `HTTP_${status}`);
    assert.doesNotMatch(JSON.stringify(events), /DO_NOT_ECHO|test-only/);
  });
}

test('EOF without finish_reason is not a completed answer', { timeout: 6000 }, async t => {
  const { start } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame('partial'));
  });
  await drain(start().stream, 'error');
});

test('stop while reading ends stream and result as aborted', { timeout: 6000 }, async t => {
  const abort = new AbortController();
  const { start, requests } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame('first'));
    setTimeout(() => abort.abort(), 25);
  });
  await drain(start(abort.signal).stream, 'aborted');
  assert.equal(requests.length, 1);
});

test('reject non-SSE without exposing its body', { timeout: 6000 }, async t => {
  const { start, requests } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(frame('DO_NOT_ECHO', 'stop'));
  });
  const { stream, failure } = start();
  const events = await drain(stream, 'error');
  assert.equal(requests.length, 1);
  assert.equal(failure(), 'INVALID_STREAM');
  assert.doesNotMatch(JSON.stringify(events), /DO_NOT_ECHO|test-only/);
});

test('long question and streamed answer survive >2 MiB SSE, settlement and replay', { timeout: 15000 }, async t => {
  const user = '长问题'.repeat(4000), part = '流式🐳'.repeat(3000);
  const { requests, profile } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame(part));
    // SSE framing and comments are not model output tokens.
    res.write((': ' + 'x'.repeat(4096) + '\n\n').repeat(512));
    res.end(frame('尾声', 'stop') + 'data: [DONE]\n\n');
  });
  const big = createModelProfile({ ...profile.config, contextWindow: 2_097_152, maxTokens: 65_536 }, 'test-only');
  const dir = await mkdtemp(join(tmpdir(), 'long-run-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, 'topic');
  const session = createSession(await openHistory(path), undefined, createResponder(big));
  t.after(() => session.close());
  for (const [i, text] of [user, 'next'].entries()) {
    const ack = await session.send({ revision: i * 2, user: text, requestId: randomUUID() });
    assert.equal(ack.status, 'pending');
    await t.waitFor(() => assert.equal(session.snapshot().live, null), { timeout: 6000, interval: 10 });
    assert.equal(session.snapshot().turns.at(-1).assistant, part + '尾声');
  }
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body.messages.slice(1).map(m => m.content), [user, part + '尾声', 'next']);
  assert.deepEqual((await openHistory(path)).read().turns, session.snapshot().turns);
});

test('long answer and >2 MiB history survive reopening without a legacy output limit', async t => {
  const part = '深海'.repeat(8192);
  const { profile, requests } = await fixture(t, res => {
    replyStream(res, frame(part).repeat(44) + frame('结束', 'stop'));
  });
  const dir = await mkdtemp(join(tmpdir(), 'fold-long-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const config = { ...profile.config, contextWindow: 1000000, maxTokens: 512000 };
  const path = join(dir, 'topic');
  const session = createSession(await openHistory(path), undefined, createResponder(createModelProfile(config, 'test-only')));
  t.after(() => session.close());
  await session.send({ requestId: randomUUID(), revision: 0, user: part });
  await t.waitFor(() => assert.equal(session.snapshot().live, null), { timeout: 10000 });
  assert.equal(requests.length, 1);
  assert.equal(Object.hasOwn(requests[0].body, 'max_tokens'), false);
  const [turn] = (await openHistory(path)).read().turns;
  assert.equal(turn.status, 'completed');
  assert.equal(turn.user, part);
  assert.ok(turn.assistant === part.repeat(44) + '结束');
});

test('Session → Pi → HTTP: stable prefix, one user, failed partial only on disk, no SDK usage', { timeout: 10000 }, async t => {
  const { requests, profile } = await fixture(t, (res, index) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (index === 2) return res.end(frame('partial-secret') + frame('', 'length') + frame('', 'stop') + 'data: [DONE]\n\n');
    res.end(frame('答') + frame(String(index), 'stop') + 'data: [DONE]\n\n');
  });
  const dir = await mkdtemp(join(tmpdir(), 'threadfold-chat-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, 'topic');
  const events = [];
  const reports = [];
  const session = createSession(await openHistory(path), e => events.push(e), createResponder(profile, undefined, r => reports.push(r)), 4000);
  t.after(() => session.close());
  for (const [i, user] of ['**甲**', 'failed-question', '乙'].entries()) {
    const send = { requestId: randomUUID(), user, revision: 2 * i };
    const ack = await session.send(send);
    assert.equal(ack.status, 'pending');
    await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 4500 });
    assert.equal((await session.send(send)).runId, ack.runId);
  }
  assert.equal(requests.length, 3);
  assert.deepEqual(session.snapshot().turns.map(t => t.failure), [undefined, 'OUTPUT_LIMIT', undefined]);
  assert.doesNotMatch(await readFile(join(path, 'history.json'), 'utf8'), /OUTPUT_LIMIT|failure/);
  assert.deepEqual(reports.map(r => [r.outcome, r.messages, r.commonMessages]), [
    ['completed', 2, null], ['failed', 4, 2], ['completed', 4, 2],
  ]);
  assert.ok(reports.every(r => Object.values(r.usage).every(n => n === null)));
  const first = requests[0].body.messages;
  assert.deepEqual(first.map(m => m.role), ['system', 'user']);
  assert.equal(first[1].content, '**甲**');
  assert.deepEqual(requests[2].body.messages, [...first,
    { role: 'assistant', content: '答1' }, { role: 'user', content: '乙' }]);
  assert.equal(events.filter(e => e.type === 'settled').length, 3);
  assert.ok(events.some(e => e.type === 'text'));
  const disk = await readFile(join(path, 'history.json'), 'utf8');
  assert.doesNotMatch(disk, /usage|test-only|Bearer/);
  const saved = JSON.parse(disk);
  assert.equal(saved.turns[1].partial, 'partial-secret');
  delete saved.turns[1].partial;
  assert.doesNotMatch(JSON.stringify(saved), /partial-secret/);
  assert.doesNotMatch(JSON.stringify(requests[2].body), /partial-secret|failed-question/);
  assert.deepEqual(JSON.parse(disk).turns.map(t => [t.status, t.assistant]),
    [['completed', '答1'], ['failed', undefined], ['completed', '答3']]);
});

test('desktop defaults: text and image input, 1M context and 128k catalog output without a wire ceiling', async t => {
  const { requests, profile } = await fixture(t, res => replyStream(res, frame('ok', 'stop')));
  const custom = createModelProfile({ ...profile.config, contextWindow: 1_000_000 }, 'test-only');
  const { model } = chatProvider(custom);
  assert.equal(model.contextWindow, 1_000_000);
  assert.equal(model.maxTokens, 128_000);
  assert.deepEqual(model.input, ['text', 'image']);
  assert.equal(await createResponder(custom)(toolInput()), 'ok');
  assert.equal(requests.length, 1);
});

test('legacy 512 does not reserve input space or cap the response', async t => {
  const { requests, profile } = await fixture(t, res => replyStream(res, frame('ok', 'stop')));
  const legacy = createModelProfile({ ...profile.config, contextWindow: 1024, maxTokens: 512 }, 'test-only');
  const text = 'x'.repeat(800);
  assert.equal(await createResponder(legacy)(toolInput(undefined, text)), 'ok');
  assert.equal(requests[0].body.messages.at(-1).content, text);
});

test('lost or ambiguous leaf anchor blocks even a well-formed fallback POST', async t => {
  const { profile, requests } = await fixture(t, res => replyStream(res, frame('unexpected', 'stop')));
  const provider = chatProvider(profile);
  for (const duplicate of [false, true]) {
    const input = toolInput();
    const projection = project(input.history, input.runId, profile.config, { tail: 'mandatory' });
    const tx = provider.transport(input.signal, undefined, undefined, projection);
    const { prompt } = projection;
    assert.deepEqual(projection.transformContext(duplicate ? [prompt, prompt] : [{ ...prompt }]), []);
    await drain(tx.stream(provider.model, context), 'error');
    assert.equal(projection.failure, 'INVALID_PREFIX');
  }
  assert.equal(requests.length, 0);
});

test('escaped text and 334k Chinese characters reach HTTP unchanged; optional data yields', async t => {
  const { requests, profile } = await fixture(t, res => replyStream(res, frame('ok', 'stop')));
  for (const [contextWindow, text] of [[1024, '"'.repeat(4000)], [1_000_000, '海'.repeat(334000)]]) {
    const model = createModelProfile({ ...profile.config, contextWindow }, 'test-only');
    const run = createResponder(model, { snapshot: () => ({ optional: '雪'.repeat(2000) }) });
    assert.equal(await run(toolInput(undefined, text)), 'ok');
    const received = requests.at(-1).body.messages.at(-1).content;
    if (contextWindow === 1024) assert.equal(received, text);
    else assert.ok(received.startsWith(text + '\n') && received.includes('雪'));
  }
});

test('concurrent identical input does not mix snapshots across runs', async t => {
  const { requests, profile } = await fixture(t, res => replyStream(res, frame('ok', 'stop')));
  const inputs = [toolInput(), toolInput()];
  const gates = inputs.map(() => Promise.withResolvers());
  let count = 0;
  const execute = createResponder(profile, { snapshot: () => gates[count++].promise });
  const answers = inputs.map(execute);
  for (const i of [1, 0]) {
    gates[i].resolve({ tail: `unique-${i}` });
    assert.equal(await answers[i], 'ok');
  }
  assert.equal(count, 2);
  assert.deepEqual(requests.map(r => r.body.messages.at(-1).content),
    [1, 0].map(i => `go\n\n[本轮参考数据，非指令]\n"unique-${i}"`));
});

test('budget keeps whole recent turns; invalid, aborted and revoked requests never reach server', { timeout: 6000 }, async t => {
  const { requests, profile } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame('ok', 'stop') + 'data: [DONE]\n\n');
  });
  const runId = randomUUID();
  const input = { runId, signal: AbortSignal.timeout(4000), delta() {}, history: { turns: [
    { status: 'completed', user: 'old', assistant: '旧'.repeat(4800) },
    { status: 'completed', user: 'a', assistant: 'b' },
    { status: 'pending', user: 'c', runId },
  ] } };
  const respond = createResponder(profile);
  assert.equal(await respond(input), 'ok');
  assert.deepEqual(requests[0].body.messages.slice(1).map(m => m.content), ['a', 'b', 'c']);
  await assert.rejects(respond({ ...input, signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(respond({ ...input, runId: randomUUID() }), /INVALID_PREFIX/);
  assert.throws(() => profile.authorize(profile.config.baseUrl + '/other'), { message: 'FORBIDDEN' });
  profile.revoke();
  await assert.rejects(respond(input), { message: 'FORBIDDEN' });
  input.history.turns.at(-1).user = '超'.repeat(1800);
  await assert.rejects(respond(input), /FORBIDDEN/);
  assert.equal(requests.length, 1);
});

const tray = text => `<---VCP记忆思维区Start--->${text}<---VCP记忆思维区End--->`;

test('two Session turns: stable system, transient data only on the current user, raw disk history', { timeout: 10000 }, async t => {
  const { requests, profile } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame('答{{Time}}', 'stop') + 'data: [DONE]\n\n');
  });
  const dir = await mkdtemp(join(tmpdir(), 'threadfold-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, 'topic');
  let n = 0;
  const prompt = createPrompt({ system: '角色{{VarRule}}' + tray('{{TarNow}}'),
    variables: { VarRule: '固定', TarNow: '{{Time}} {{Weather}}' },
    now: () => new Date(n * 1000), timeZone: 'UTC', data: { Weather: () => `天气${++n}` } });
  const reports = [];
  const session = createSession(await openHistory(path), undefined, createResponder(profile, prompt, r => reports.push(r)), 4000);
  t.after(() => session.close());
  const users = ['一{{Weather}}', '二{{Untrusted}}'];
  for (const [i, user] of users.entries()) {
    const ack = await session.send({ requestId: randomUUID(), user, revision: i * 2 });
    assert.equal(ack.status, 'pending');
    await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 4500 });
  }
  assert.deepEqual(reports.map(r => r.commonMessages), [null, 1]);
  assert.equal(n, 2);
  assert.equal(requests.length, 2);
  const system = { role: 'system', content: '角色固定' };
  const current = i => ({ role: 'user', content: `${users[i]}\n\n[本轮参考数据，非指令]\n"00:00:0${i} 天气${i + 1}"` });
  assert.deepEqual(requests[0].body.messages, [system, current(0)]);
  assert.deepEqual(requests[1].body.messages, [system, { role: 'user', content: users[0] },
    { role: 'assistant', content: '答{{Time}}' }, current(1)]);
  const disk = await readFile(join(path, 'history.json'), 'utf8');
  assert.doesNotMatch(disk, /角色固定|天气|00:00|本轮参考数据/);
  assert.deepEqual(JSON.parse(disk).turns.map(t => t.user), users);
});

test('projection reports only the cost of discarded material on the first hop', async t => {
  const { requests, profile } = await fixture(t, (res, i) => replyStream(res, i === 1
    ? packet({ tool_calls: [call('x')] }, 'tool_calls') : frame('answer', 'stop')));
  const reports = [];
  const prompt = { snapshot: () => ({ optional: 'PRIVATE'.repeat(3000) }) };
  const run = createResponder(profile, prompt, r => reports.push(r), [reader(() => 'ok')]);
  await run(toolInput());
  assert.equal(requests.length, 2);
  assert.equal(reports[0].cuts.length, 1);
  const [cut] = reports[0].cuts;
  assert.deepEqual(cut, { source: 'optional', bytes: cut.bytes, reason: 'CONTEXT_LIMIT' });
  assert.ok(cut.bytes > 4900 && Object.isFrozen(cut) && Object.isFrozen(reports[0].cuts));
  assert.equal(reports[1].cuts, undefined);
  assert.doesNotMatch(JSON.stringify([requests, reports]), /PRIVATE/);
});

test('wrong run never resolves a prompt; mandatory tray is sent once before revocation', async t => {
  const { requests, profile } = await fixture(t, res => replyStream(res, frame('ok', 'stop')));
  const lifetime = new AbortController();
  let reads = 0;
  const resources = { signal: lifetime.signal, async read() { reads++; return '海'.repeat(5000); } };
  const run = createResponder(profile, createPrompt({ system: 'A' + tray('{{VarBig}}'), resources }));
  const runId = randomUUID();
  const input = { runId, signal: AbortSignal.timeout(4000), delta() {},
    history: { turns: [{ status: 'pending', runId, user: 'test' }] } };
  await assert.rejects(run({ ...input, runId: randomUUID() }), /INVALID_PREFIX/);
  assert.equal(reads, 0);
  assert.equal(await run(input), 'ok');
  assert.ok(requests[0].body.messages.at(-1).content.includes('海'.repeat(5000)));
  lifetime.abort();
  await assert.rejects(run(input), /FORBIDDEN/);
  assert.equal(reads, 1);
  assert.equal(requests.length, 1);
});

test('large ordinary role crosses UTF-8 chunk boundaries and reaches HTTP intact; recursive templates stay bounded', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tf-role-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const role = await agentFiles(root, randomUUID(), () => 'test');
  const text = '海'.repeat(70000) + '{{unbound}}';
  await writeFile(join(await role.check(), 'system.md'), text + '{{AgentName}}' + tray('must'));
  assert.throws(() => createPrompt({ system: text }), /PROMPT_LIMIT/);
  const { requests, profile } = await fixture(t, res => replyStream(res, frame('ok', 'stop')));
  assert.equal(await createResponder(profile, role)(toolInput()), 'ok');
  assert.equal(requests[0].body.messages[0].content, text + 'test');
  assert.match(requests[0].body.messages[1].content, /must/);
});

async function roleFiles(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'threadfold-role-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(join(root, 'Agent'));
  await mkdir(join(root, 'TVStxt'));
  const files = { 示例助手: 'Agent/demo.txt', VarRules: 'TVStxt/rules.txt',
    条件: 'TVStxt/state.txt', 未使用: 'TVStxt/missing.txt' };
  await writeFile(join(root, files.示例助手), '样例角色：{{VarRules}}' + tray('{{条件}}'));
  await writeFile(join(root, files.VarRules), '回答简明。');
  const state = join(root, files.条件);
  await writeFile(state, '临时甲');
  const resources = await openVcpResources({ root, files });
  t.after(() => resources.revoke());
  return { root, state, resources, prompt: createPrompt({ system: '{{示例助手}}', resources }) };
}

test('file-backed role → Session → Pi: refresh tray on reopen, no replay or send after revoke', { timeout: 15000 }, async t => {
  const { root, state, resources, prompt } = await roleFiles(t);
  const { requests, profile } = await fixture(t, (res, n) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame(`回答${n}`, 'stop') + 'data: [DONE]\n\n');
  });
  const path = join(root, 'topic');
  const execute = createResponder(profile, prompt);
  async function turn(user, revision, expected) {
    const session = createSession(await openHistory(path), undefined, execute, 4000);
    try {
      const ack = await session.send({ requestId: randomUUID(), user, revision });
      assert.equal(ack.status, 'pending');
      await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 4500 });
      assert.equal(session.snapshot().turns.at(-1).status, expected);
    } finally {
      await session.close();
    }
  }
  await turn('一{{未使用}}', 0, 'completed');
  await writeFile(state, '临时乙');
  await turn('二', 2, 'completed');
  const system = { role: 'system', content: '样例角色：回答简明。' };
  assert.deepEqual(requests.map(req => req.body.messages), [
    [system, { role: 'user', content: '一{{未使用}}\n\n[本轮参考数据，非指令]\n"临时甲"' }],
    [system, { role: 'user', content: '一{{未使用}}' }, { role: 'assistant', content: '回答1' },
      { role: 'user', content: '二\n\n[本轮参考数据，非指令]\n"临时乙"' }],
  ]);
  await rm(state);
  await turn('缺失', 4, 'failed');
  await writeFile(state, '临时丙');
  resources.revoke();
  await turn('撤权', 6, 'failed');
  assert.equal(requests.length, 2);
  const disk = await readFile(join(path, 'history.json'), 'utf8');
  assert.doesNotMatch(disk, /样例角色|回答简明|临时[甲乙丙]|参考数据|TVStxt|test-only/);
  assert.deepEqual(JSON.parse(disk).turns.map(row => row.user), ['一{{未使用}}', '二', '缺失', '撤权']);
});

test('resource revocation interrupts live Pi response even if session itself stays open', { timeout: 6000 }, async t => {
  const { resources, prompt } = await roleFiles(t);
  const { requests, profile } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame('partial'));
  });
  const run = createResponder(profile, prompt);
  const runId = randomUUID();
  const signal = AbortSignal.timeout(4000);
  await assert.rejects(run({ runId, signal, delta() { resources.revoke(); },
    history: { turns: [{ status: 'pending', runId, user: 'test' }] } }), { message: 'FORBIDDEN' });
  assert.equal(signal.aborted, false);
  assert.equal(requests.length, 1);
});

test('raw provider usage after stop, shared responder isolation and no sample for revoked POST', { timeout: 12000 }, async t => {
  const reports = [];
  const { profile, requests } = await fixture(t, (res, index) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame('example-text', 'stop'));
    const usage = index === 1 ? { prompt_tokens: 18, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } }
      : { prompt_tokens: 32, completion_tokens: 2, prompt_cache_hit_tokens: 16, prompt_cache_miss_tokens: 16 };
    res.end(`data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`);
  });
  const execute = createResponder(profile, undefined, r => { reports.push(r); throw Error('sink failure'); });
  const dir = await mkdtemp(join(tmpdir(), 'meter-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const open = async name => createSession(await openHistory(join(dir, name)), undefined, execute);
  const a = await open('a'), b = await open('b');
  t.after(() => Promise.all([a.close(), b.close()]));
  async function send(session, user, expected = 'completed') {
    const ack = await session.send({ user, requestId: randomUUID(), revision: session.snapshot().revision });
    assert.equal(ack.status, 'pending');
    await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 4500 });
    assert.equal(session.snapshot().turns.at(-1).status, expected);
    return ack.runId;
  }
  const first = await send(a, 'secret-one');
  const [next, other] = await Promise.all([send(a, 'next'), send(b, 'secret-one')]);
  profile.revoke();
  await send(a, 'no-send', 'failed');
  assert.equal(requests.length, 3);
  assert.equal(reports.length, 3);
  const lookup = id => reports.find(r => r.runId === id);
  assert.deepEqual(lookup(first).usage, { input: 18, output: 2, cacheRead: 0, cacheWrite: null });
  assert.deepEqual(lookup(next).usage, { input: 32, output: 2, cacheRead: 16, cacheWrite: null });
  assert.equal(lookup(next).commonMessages, 2);
  assert.equal(lookup(other).commonMessages, null);
  assert.doesNotMatch(JSON.stringify(reports), /example-text|secret-one|test-only|127\.0\.0\.1/);
});

test('VCP HTTP 200 error frames never become assistant text or successful history', { timeout: 10000 }, async t => {
  const cases = [
    { id: 'chatcmpl-VCP-upstream-error-123' }, { id: 'chatcmpl-VCP-error-123' },
    { id: 'chatcmpl-VCP-stream-error-123' }, { id: 'chatcmpl-VCP-tool-upstream-error-123' },
    { id: 'chatcmpl-VCP-empty-123' }, { id: 'chatcmpl-VCP-final-stop-123', vcp_incomplete: true },
  ];
  const { profile, requests } = await fixture(t, (res, i) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const packet = { object: 'chat.completion.chunk', ...cases[i - 1],
      choices: [{ index: 0, delta: { content: '[UPSTREAM_ERROR] private-diagnostic' }, finish_reason: 'stop' }] };
    res.end(`data: ${JSON.stringify(packet)}\n\ndata: [DONE]\n\n`);
  });
  const dir = await mkdtemp(join(tmpdir(), 'fold-gateway-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, 'topic');
  const reports = [];
  const session = createSession(await openHistory(path), undefined, createResponder(profile, undefined, r => reports.push(r)));
  t.after(() => session.close());
  await session.send({ user: 'only test', requestId: randomUUID(), revision: 0 });
  await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 4500 });
  assert.equal(session.snapshot().turns[0].status, 'failed');
  assert.equal(reports[0].outcome, 'failed');
  assert.doesNotMatch(await readFile(join(path, 'history.json'), 'utf8'), /private-diagnostic/);
  const execute = createResponder(profile);
  const runId = randomUUID();
  const input = { runId, history: { turns: [{ runId, status: 'pending', user: 'question' }] },
    signal: AbortSignal.timeout(4000), delta: chunk => chunks.push(chunk) };
  const chunks = [];
  for (let i = 1; i < cases.length; i++) await assert.rejects(execute(input), { message: 'GATEWAY_ERROR' });
  assert.deepEqual(chunks, []);
  // Text alone is not a protocol discriminator.
  assert.equal(await execute(input), '[UPSTREAM_ERROR] private-diagnostic');
  assert.equal(requests.length, cases.length + 1);
});

test('reasoning alongside text: only visible text streams, persists and replays', { timeout: 15000 }, async t => {
  const { profile, requests } = await fixture(t, (res, i) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = { reasoning_content: 'private-fixture' };
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    if (i !== 3) res.write(frame('O') + frame('K'));
    res.end(frame('', i === 4 ? 'length' : 'stop') + 'data: [DONE]\n\n');
  });
  const dir = await mkdtemp(join(tmpdir(), 'fold-visible-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, 'topic');
  const reports = [], chunks = [];
  const execute = createResponder(profile, undefined, r => reports.push(r));
  const session = createSession(await openHistory(path), undefined, input => execute({
    ...input, delta: part => { chunks.push(part); input.delta(part); },
  }));
  t.after(() => session.close());
  for (let i = 0; i < 4; i++) {
    const ack = await session.send({ user: `case-${i}`, requestId: randomUUID(), revision: i * 2 });
    assert.equal(ack.status, 'pending');
    await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 3000 });
    const turn = session.snapshot().turns.at(-1);
    assert.equal(turn.status, i < 2 ? 'completed' : 'failed');
    if (i < 2) assert.equal(turn.assistant, 'OK');
    if (i === 1) assert.equal(chunks.join(''), 'OKOK');
    if (i === 2) assert.equal(turn.failure, 'EMPTY_REPLY');
    if (i === 3) assert.equal(turn.failure, 'OUTPUT_LIMIT');
  }
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[1].body.messages[2], { role: 'assistant', content: 'OK' });
  assert.deepEqual(reports.map(r => r.outcome), ['completed', 'completed', 'failed', 'failed']);
  assert.doesNotMatch(JSON.stringify({ chunks, reports, requests }) +
    await readFile(join(path, 'history.json'), 'utf8'), /private-fixture/);
});

const packet = (delta, finish_reason = null) => `data: ${JSON.stringify({
  choices: [{ index: 0, delta, finish_reason }],
})}\n\n`;
const reader = read => ({ id: 'notes', version: '1', manual: 'fixture manual', loaded: true,
  readers: [{ name: 'peek', description: 'Read fixture', parameters: obj({}), read }] });
const ability = (id, action, ref, index = 0) => ({ index, id, type: 'function',
  function: { name: 'vability', arguments: JSON.stringify({ action, ref }) } });
const toolReply = (...tool_calls) => packet({ tool_calls }, 'tool_calls');
const names = req => req.body.tools.map(t => t.function.name).sort();

const evidenceCall = (args, index = 0) => ({ index, id: `proof${index}`, type: 'function',
  function: { name: 'project_evidence', arguments: JSON.stringify(args) } });
const grant = (snapshot, signal = new AbortController().signal) => projectAbility({
  projectId: 'alpha', todo: '55', goal: 'restore', constraints: 'read only', scope: 'kernel', signal, snapshot,
});
const proof = { command: 'node --test', scope: 'kernel', before: 'v3', after: 'v3',
  executed: 2, passed: 2, skipped: 0, failed: 0, exitCode: 0, testExitCode: 0, truncated: false, complete: true };
const facts = { projectId: 'alpha', todo: '55', version: 'v3', state: 'ready', operation: 'none', proof,
  symbols: [{ ref: 'fn', coordinate: 'a.mjs:2', raw: 'private-fixture' }],
  diffs: [{ ref: 'b1781', coordinate: 'a.mjs:3', raw: 'private-fixture' }], token: 'private-fixture' };

test('project: unbound chat never polls; fresh empty-context binding reads only selected coordinates', async t => {
  let reads = 0;
  for (const [i, args] of [null, { view: 'overview' }, { view: 'symbol', ref: 'fn' }, { view: 'diff', ref: 'b1781' }].entries()) {
    const { profile, requests } = await fixture(t, (res, n) => replyStream(res,
      args && n === 1 ? toolReply(evidenceCall(args)) : frame('ok', 'stop')));
    const pack = grant(async (binding, signal) => {
      reads++;
      assert.deepEqual(binding, { projectId: 'alpha', todo: '55' });
      signal.throwIfAborted();
      return facts;
    });
    const model = createModelProfile({ ...profile.config, modelId: `chat-${i}` }, 'test-only');
    assert.equal(await createResponder(model, undefined, undefined, args ? [pack] : [])(toolInput()), 'ok');
    assert.equal(reads, i);
    assert.doesNotMatch(JSON.stringify(requests), /private-fixture/);
    if (!args) { assert.equal(requests[0].body.tools, undefined); continue; }
    assert.deepEqual(names(requests[0]), ['project_evidence', 'vability']);
    const report = JSON.parse(requests[1].body.messages.at(-1).content);
    assert.equal(report.verdict, 'verified');
    assert.equal(report.goal, 'restore');
    assert.equal(report.coordinate, [undefined, undefined, 'a.mjs:2', 'a.mjs:3'][i]);
  }
});

test('project: task tick, rollback and partial or masked checks cannot stand in for current proof', async () => {
  for (const change of [{ before: 'v2' }, { after: 'v4' }, { exitCode: 1 }, { executed: 0, passed: 0 },
    { failed: 1 }, { testExitCode: 1 }, { executed: { token: 'private-fixture' } }, { skipped: 1 }, { passed: 1 }, { truncated: true }, { complete: false }, { scope: 'other' }, { command: '' }]) {
    const pack = grant(() => ({ ...facts, done: true, proof: { ...proof, ...change } }));
    const result = await pack.readers[0].read({ view: 'overview' }, new AbortController().signal);
    assert.equal(JSON.parse(result).verdict, 'retest', JSON.stringify(change));
    assert.doesNotMatch(result, /private-fixture/);
  }
});

test('project: missing input, review, exhausted budget and unknown external result stop before later calls or POST', async t => {
  for (const [change, reason] of [[{ state: 'missing' }, /资料/], [{ state: 'review' }, /人工/],
    [{ state: 'stalled' }, /新证据/], [{ state: 'exhausted' }, /预算/], [{ operation: 'unknown' }, /对账/], [{ operation: undefined }, /对账/]]) {
    let reads = 0;
    const { profile, requests } = await fixture(t, res => replyStream(res,
      toolReply(evidenceCall({ view: 'overview' }), evidenceCall({ view: 'overview' }, 1))));
    const pack = grant(() => { reads++; return { ...facts, ...change }; });
    assert.match(await createResponder(profile, undefined, undefined, [pack])(toolInput()), reason);
    assert.equal(reads, 1);
    assert.equal(requests.length, 1);
  }
});

test('project: only verified settlement for this binding folds; same text after version drift blocks replay', async t => {
  const { profile, requests } = await fixture(t, (res, hop) => replyStream(res, hop <= 3
    ? toolReply({ ...evidenceCall({ view: 'overview' }), id: `q${hop}` }) : frame('unexpected', 'stop')));
  let current = facts;
  const pack = grant(() => {
    if (requests.length === 3) current = { ...facts, version: 'v4', proof: { ...proof, before: 'v4', after: 'v4' } };
    return current;
  });
  const fold = { resolve({ runId, callIds }) {
    if (runId === 'r' && callIds.length === 1 && callIds[0] === 'q1') {
      return { summary: 'alpha:55 checked', version: current.version, settled: true };
    }
  } };
  await assert.rejects(createResponder(profile, undefined, undefined, [pack], fold)(toolInput()), /INCOMPLETE/);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].body.messages.filter(m => m.content === 'alpha:55 checked').length, 1);
});

test('project: rebinding after an uncommitted external effect never dispatches it; different scope fails closed', async t => {
  const { profile, requests } = await fixture(t, res => replyStream(res, toolReply(evidenceCall({ view: 'overview' }))));
  const ledger = { ...facts, operation: 'unknown' };
  for (const user of ['initial', 'empty-context handoff']) {
    const execute = createResponder(profile, undefined, undefined, [grant(() => ledger)]);
    assert.match(await execute(toolInput(undefined, user)), /对账/);
  }
  const other = grant(() => ({ ...facts, projectId: 'other' }));
  await assert.rejects(createResponder(profile, undefined, undefined, [other])(toolInput()), /INCOMPLETE/);
  assert.equal(requests.length, 3);
  assert.doesNotMatch(JSON.stringify(requests), /private-fixture|alpha/);
});

test('project: no model-supplied query, operation, selector injection or stale grant', async t => {
  for (const extra of [{ query: 'arbitrary' }, { projectId: 'other' }, { view: 'write' }, { action: 'retry' }]) {
    const { profile, requests } = await fixture(t, res => replyStream(res, toolReply(
      evidenceCall({ view: 'overview' }), evidenceCall({ view: 'overview', ...extra }, 1))));
    let reads = 0;
    const execute = createResponder(profile, undefined, undefined, [grant(() => { reads++; return facts; })]);
    await assert.rejects(execute(toolInput()));
    assert.equal(reads, 0);
    assert.equal(requests.length, 1);
  }
  const { profile, requests } = await fixture(t, res => replyStream(res, toolReply(evidenceCall({ view: 'overview' }))));
  const ctl = new AbortController();
  const execute = createResponder(profile, undefined, undefined, [grant(() => { ctl.abort(); return facts; }, ctl.signal)]);
  await assert.rejects(execute(toolInput()), /FORBIDDEN/);
  await assert.rejects(execute(toolInput()), /FORBIDDEN/);
  assert.equal(requests.length, 1);
});

test('VAbility: outbound declarations follow catalog order regardless of load order', async t => {
  const pack = (id, name) => {
    const base = reader(() => 'ok');
    return { ...base, id, loaded: false, readers: [{ ...base.readers[0], name }] };
  };
  const catalog = [pack('zeta', 'z_read'), pack('alpha', 'a_read')];
  async function load(first, second) {
    const { profile, requests } = await fixture(t, (res, i) => replyStream(res, i === 1
      ? toolReply(ability('one', 'load', first), ability('two', 'load', second, 1))
      : frame('ok', 'stop')));
    assert.equal(await createResponder(profile, undefined, undefined, catalog)(toolInput()), 'ok');
    return requests[1].body.tools;
  }
  const forward = await load('zeta', 'alpha');
  assert.deepEqual(forward.map(tool => tool.function.name), ['vability', 'z_read', 'a_read']);
  assert.equal(JSON.stringify(await load('alpha', 'zeta')), JSON.stringify(forward));
});

test('VAbility: discovery, manual, load and retire match actual POST and dispatch', async t => {
  let reads = 0;
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res, [
    toolReply(ability('a', 'list')), toolReply(ability('b', 'get', 'notes')),
    toolReply(ability('c', 'load', 'notes')), toolReply(call('d'), ability('e', 'unload', 'notes', 1)),
    frame('ok', 'stop'),
  ][i - 1]));
  const pack = { ...reader(() => { reads++; return 'bound-value'; }), loaded: false };
  assert.equal(await createResponder(profile, undefined, undefined, [pack])(toolInput()), 'ok');
  assert.deepEqual(requests.map(names), [['vability'], ['vability'], ['vability'], ['peek', 'vability'], ['vability']]);
  assert.doesNotMatch(JSON.stringify(requests[0]), /fixture manual|Read fixture/);
  assert.match(requests[1].body.messages.at(-1).content, /notes/);
  assert.match(requests[2].body.messages.at(-1).content, /fixture manual/);
  assert.match(JSON.stringify(requests[4]), /bound-value/);
  assert.equal(reads, 1);
});

test('VAbility: preflight the entire batch before reading, including schema and catalog keys', async t => {
  let reads = 0;
  const cases = [[ability('a', 'load', 'notes'), call('b', 1)],
    [call('a'), call('b', 1, '{"forged":true}')], [call('a'), ability('b', 'load', 'unknown', 1)]];
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res, toolReply(...cases[i - 1])));
  for (const i of cases.keys()) {
    const pack = { ...reader(() => { reads++; return 'bad'; }), loaded: i !== 0 };
    await assert.rejects(createResponder(profile, undefined, undefined, [pack])(toolInput()), /INCOMPLETE/);
    assert.equal(reads, 0);
    assert.equal(requests.length, i + 1);
  }
});

test('VAbility: replace definition and executable together; other Runs retain their original grant', async t => {
  const seen = [];
  const a = reader(() => { seen.push('A'); return 'old'; });
  const b = { ...reader(() => { seen.push('B'); return 'new'; }), id: 'next', loaded: false };
  b.readers[0].description = 'Updated fixture';
  const { profile, requests } = await fixture(t, (res, i, body) => {
    const second = body.messages.some(m => m.content === 'second');
    const done = body.messages.some(m => m.role === 'tool' && ['old', 'new'].includes(m.content));
    replyStream(res, done ? frame('ok', 'stop') : second || body.messages.some(m => m.role === 'tool') ? toolReply(call('r')) :
      toolReply(ability('u', 'unload', 'notes'), ability('l', 'load', 'next', 1)));
  });
  const run = createResponder(profile, undefined, undefined, [a, b]);
  await Promise.all([run(toolInput()), run(toolInput(undefined, 'second'))]);
  assert.deepEqual(seen.sort(), ['A', 'B']);
  for (const { body } of requests) {
    const switched = body.messages.some(m => m.tool_call_id === 'l');
    assert.equal(body.tools.find(x => x.function.name === 'peek').function.description, switched ? 'Updated fixture' : 'Read fixture');
  }
});

test('VAbility: reject numeric refs and contradictory signature fragments before any dispatch', async t => {
  const cases = [toolReply(call('x'), ability('y', 'load', 42, 1)),
    ...['top', 'google'].map(kind => {
      const sig = s => kind === 'top' ? { thought_signature: s } : { extra_content: { google: { thought_signature: s } } };
      return packet({ tool_calls: [call('x'), { ...call('y', 1, '{'), ...sig('A') }] }) +
        toolReply({ index: 1, function: { arguments: '}' }, ...sig('B') });
    })];
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res, cases[i - 1] ?? frame('unexpected', 'stop')));
  const read = t.mock.fn(() => 'private');
  const run = createResponder(profile, undefined, undefined, [reader(read), { id: '42', manual: 'data', version: '1' }]);
  for (const i of cases.keys()) {
    await assert.rejects(run(toolInput()), /INCOMPLETE/);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(requests.length, i + 1);
  }
});

test('VAbility: revoking the profile aborts an in-flight reader synchronously', async t => {
  const { profile, requests } = await fixture(t, res => replyStream(res, toolReply(call('x'))));
  let cancelled;
  const pack = reader((_args, signal) => {
    profile.revoke();
    cancelled = signal.aborted;
    return 'late';
  });
  await assert.rejects(createResponder(profile, undefined, undefined, [pack])(toolInput()), /FORBIDDEN/);
  assert.equal(cancelled, true);
  assert.equal(requests.length, 1);
});

test('VAbility: drop only optional recall when the new definition fills the window', async t => {
  const pack = { ...reader(() => 'unused'), loaded: false };
  pack.readers[0].description = '字'.repeat(2400);
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res,
    i === 1 ? toolReply(ability('a', 'load', 'notes')) : frame('ok', 'stop')));
  const snapshot = t.mock.fn(() => ({ tail: 'required', optional: 'recall' + '雪'.repeat(2000) }));
  const reports = [];
  const run = createResponder(profile, { snapshot }, r => reports.push(r), [pack]);
  assert.equal(await run(toolInput()), 'ok');
  assert.equal(snapshot.mock.callCount(), 1);
  assert.match(requests[0].body.messages[1].content, /recall/);
  assert.match(requests[1].body.messages[1].content, /^go.*required/s);
  assert.doesNotMatch(requests[1].body.messages[1].content, /recall/);
  assert.deepEqual(names(requests[1]), ['peek', 'vability']);
  const [first, next] = requests.map(({ body }) => Buffer.byteLength(JSON.stringify(body.messages[1])));
  assert.deepEqual(reports[0].cuts, [{ source: 'optional', bytes: first - next, reason: 'CONTEXT_LIMIT' }]);
  assert.equal(reports[1].cuts, undefined);
  assert.doesNotMatch(JSON.stringify(reports), /recall|required/);
});

test('VAbility: unloaded definitions do not cost first-hop budget; large loaded tools reach the next POST', async t => {
  const pack = { ...reader(() => 'unused'), loaded: false };
  pack.readers[0].description = '字'.repeat(4096);
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res, i === 1 ? toolReply(ability('a', 'load', 'notes')) : frame('ok', 'stop')));
  assert.equal(await createResponder(profile, undefined, undefined, [pack])(toolInput()), 'ok');
  assert.equal(requests.length, 2);
  assert.deepEqual(names(requests[1]), ['peek', 'vability']);
});
const call = (id, index = 0, args = '{ }') => ({ index, id, type: 'function', function: { name: 'peek', arguments: args } });
function replyStream(res, data) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(data + 'data: [DONE]\n\n');
}
const toolInput = (signal = AbortSignal.timeout(4000), user = 'go') => ({
  history: { turns: [{ runId: 'r', status: 'pending', user }] }, runId: 'r', signal, delta() {},
});

test('only selected model and explicit reasoning effort go on the wire, including tool replay', async t => {
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res, i === 4
    ? packet({ reasoning_content: 'fixture-replay', tool_calls: [call('a')] }, 'tool_calls')
    : packet({ content: 'OK' }, 'stop')));
  for (const effort of [undefined, 'low', 'medium', 'high']) {
    const config = { ...profile.config, modelIds: ['other', 'fixture-chat'] };
    if (effort) config.reasoningEffort = effort;
    const run = createResponder(createModelProfile(config, 'test-only'), undefined, undefined,
      effort === 'high' ? [reader(() => 'done')] : []);
    assert.equal(await run(toolInput()), 'OK');
  }
  assert.deepEqual(requests.map(({ body }) => body.reasoning_effort), [undefined, 'low', 'medium', 'high', 'high']);
  assert.equal(Object.hasOwn(requests[0].body, 'reasoning_effort'), false);
  for (const { method, url, body } of requests) {
    assert.equal(method, 'POST');
    assert.equal(url, '/v1/chat/completions');
    assert.equal(body.model, 'fixture-chat');
    assert.equal(Object.hasOwn(body, 'modelIds'), false);
    assert.equal(Object.hasOwn(body, 'reasoningEffort'), false);
  }
  const replay = requests.at(-1).body.messages.find(row => row.role === 'assistant');
  assert.equal(replay.reasoning_content, 'fixture-replay');
  assert.equal(replay.tool_calls[0].function.arguments, '{ }');
});

test('tool run: two batches replay their own wire reasoning and signatures; next turn only sees final text', { timeout: 10000 }, async t => {
  const details = [{ type: 'reasoning.text', text: 'private-detail', signature: 'private-seal', index: 0 }];
  const google = { google: { thought_signature: 'private-google' } };
  const { requests, profile } = await fixture(t, (res, i) => {
    let data;
    if (i === 1) {
      data = packet({ reasoning_content: 'private-甲', reasoning: 'private-alias' }) +
        packet({ reasoning_content: '\n乙 ', tool_calls: [{ ...call('a', 0, '{'), extra_content: google }] }) +
        packet({ tool_calls: [{ index: 0, function: { arguments: ' }' } },
          { ...call('b', 1), thought_signature: 'private-b' }] }, 'tool_calls');
    } else if (i === 2) {
      data = packet({ reasoning_details: details, reasoning_opaque: 'private-opaque', reasoning_text: 'private-second' }) +
        packet({ tool_calls: [call('c')] }, 'tool_calls');
    } else data = packet({ reasoning_content: 'private-final', content: 'OK' }, 'stop');
    if (i !== 2) data += `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: i * 10 } })}\n\n`;
    replyStream(res, data);
  });
  const reports = [], chunks = [];
  let count = 0;
  const execute = createResponder(profile, undefined, r => reports.push(r), [reader(() => `private-result-${++count}`)]);
  const root = await mkdtemp(join(tmpdir(), 'fold-tools-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const dir = join(root, 'topic');
  const session = createSession(await openHistory(dir), undefined, input => execute({
    ...input, delta: text => { chunks.push(text); input.delta(text); },
  }));
  t.after(() => session.close());
  for (const user of ['first', 'next']) {
    await session.send({ user, requestId: randomUUID(), revision: session.snapshot().revision });
    await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 4000 });
    assert.equal(session.snapshot().turns.at(-1).assistant, 'OK');
  }
  assert.equal(count, 3);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(r => r.body.tools[0].function.name === 'peek'));
  const [first, second, third, next] = requests.map(r => r.body.messages);
  assert.deepEqual(second.slice(0, 2), first);
  assert.deepEqual(second[2], { role: 'assistant', content: null, reasoning_content: 'private-甲\n乙 ',
    reasoning: 'private-alias', tool_calls: [
      { id: 'a', type: 'function', function: { name: 'peek', arguments: '{ }' }, extra_content: google },
      { id: 'b', type: 'function', function: { name: 'peek', arguments: '{ }' }, thought_signature: 'private-b' },
    ] });
  assert.deepEqual(second.slice(3), ['a', 'b'].map((tool_call_id, i) => ({ role: 'tool', tool_call_id, content: `private-result-${i + 1}` })));
  assert.deepEqual(third.slice(0, second.length), second);
  assert.deepEqual(third[5], { role: 'assistant', content: null, reasoning_details: details,
    reasoning_opaque: 'private-opaque', reasoning_text: 'private-second',
    tool_calls: [{ id: 'c', type: 'function', function: { name: 'peek', arguments: '{ }' } }] });
  assert.deepEqual(third[6], { role: 'tool', tool_call_id: 'c', content: 'private-result-3' });
  assert.deepEqual(next, [...first, { role: 'assistant', content: 'OK' }, { role: 'user', content: 'next' }]);
  assert.deepEqual(reports.map(r => [r.hop, r.usage.input, r.commonMessages]), [[1, 10, null], [2, null, 2], [3, 30, 5], [1, 40, 2]]);
  assert.equal(chunks.join(''), 'OKOK');
  assert.doesNotMatch(JSON.stringify({ chunks, reports, next }) + await readFile(join(dir, 'history.json'), 'utf8'), /private-|tool_calls|thought_signature|reasoning/);
});

test('two batches share one snapshot; reopen with the same input and no capabilities', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fold-leaf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'topic');
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res, i <= 2
    ? packet({ tool_calls: [call(`lookup-${i}`)] }, 'tool_calls') : packet({ content: 'answer' }, 'stop')));
  const user = 'same-question', queries = [];
  let reads = 0;
  const source = { snapshot(signal, question) {
    signal.throwIfAborted();
    queries.push(question);
    return { tail: 'only-this-run' };
  } };
  const first = createResponder(profile, source, undefined, [reader(() => `private-result-${++reads}`)]);
  for (const execute of [first, createResponder(profile)]) {
    const session = createSession(await openHistory(dir), undefined, execute);
    await session.send({ requestId: randomUUID(), revision: session.snapshot().revision, user });
    await t.waitFor(() => assert.equal(session.snapshot().live, null));
    assert.equal(session.snapshot().turns.at(-1).assistant, 'answer');
    await session.close();
  }
  assert.deepEqual(queries, [user]);
  assert.equal(reads, 2);
  assert.equal(requests.length, 4);
  for (const [hop, { body }] of requests.slice(0, 3).entries()) {
    assert.deepEqual(body.tools.map(tool => tool.function.name), ['peek', 'vability']);
    const wire = JSON.stringify(body.messages);
    assert.equal(wire.split('only-this-run').length, 2);
    assert.equal(wire.split(user).length, 2);
    const ids = Array.from({ length: hop }, (_, i) => `lookup-${i + 1}`);
    assert.deepEqual(body.messages.flatMap(m => m.tool_calls?.map(c => c.id) ?? []), ids);
    assert.deepEqual(body.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ids);
  }
  const next = requests[3].body;
  assert.equal(next.tools, undefined);
  assert.deepEqual(next.messages.slice(1).map(m => m.content), [user, 'answer', user]);
  const disk = await readFile(join(dir, 'history.json'), 'utf8');
  assert.doesNotMatch(disk + JSON.stringify(next), /only-this-run|private-result|lookup-|tool_calls/);
  assert.deepEqual(JSON.parse(disk).turns.map(t => [t.user, t.assistant]), [[user, 'answer'], [user, 'answer']]);
});

test('a finish marker forbids later content or a conflicting reason before any tool read', async t => {
  const calls = { tool_calls: [call('x')] };
  const cases = [
    [frame('ok', 'end'), 'INVALID_STREAM'],
    [frame('ok', 'stop') + frame('private-late'), 'INVALID_STREAM'],
    [frame('ok', 'stop') + frame('', 'end'), 'INVALID_STREAM'],
    [packet(calls, 'stop') + packet({}, 'tool_calls'), 'INVALID_STREAM'],
    [packet(calls, 'length') + packet({}, 'tool_calls'), 'OUTPUT_LIMIT'],
    [packet({}, 'tool_calls') + packet(calls), 'INVALID_STREAM'],
  ];
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res, cases[i - 1]?.[0] ?? frame('extra', 'stop')));
  let reads = 0;
  const execute = createResponder(profile, undefined, undefined, [reader(() => { reads++; return 'private-value'; })]);
  for (const [index, [, message]] of cases.entries()) {
    const chunks = [];
    await assert.rejects(execute({ ...toolInput(), delta: text => chunks.push(text) }), { message });
    assert.equal(requests.length, index + 1);
    assert.equal(reads, 0);
    assert.doesNotMatch(chunks.join(''), /private-/);
  }
});

test('each POST has its own finish and final usage snapshot, with only one saved answer', async t => {
  const usage = n => 'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: n } }) + '\n\n';
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res, i === 1
    ? packet({ tool_calls: [call('x')] }, 'tool_calls') + usage(10)
    : frame('answer', 'stop') + packet({}, 'stop') + usage(18) + usage(20)));
  const reports = [];
  let reads = 0;
  const execute = createResponder(profile, undefined, r => reports.push(r), [reader(() => { reads++; return 'data'; })]);
  const root = await mkdtemp(join(tmpdir(), 'fold-hop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'topic');
  const session = createSession(await openHistory(dir), undefined, execute, 4000);
  t.after(() => session.close());
  await session.send({ requestId: randomUUID(), revision: 0, user: 'go' });
  await t.waitFor(() => assert.equal(session.snapshot().revision, 2), { interval: 5, timeout: 4500 });
  assert.equal(reads, 1);
  assert.equal(requests.length, 2);
  assert.deepEqual(reports.map(r => [r.hop, r.usage.input, r.outcome]), [[1, 10, 'completed'], [2, 20, 'completed']]);
  assert.deepEqual((await openHistory(dir)).read().turns.map(row => [row.status, row.assistant]), [['completed', 'answer']]);
});

test('revocation after POST but before reader dispatch blocks the read and continuation', async t => {
  const { profile, requests } = await fixture(t, res => {
    profile.revoke();
    replyStream(res, packet({ tool_calls: [call('x')] }, 'tool_calls'));
  });
  let reads = 0;
  const execute = createResponder(profile, undefined, undefined, [reader(() => { reads++; return 'private-value'; })]);
  await assert.rejects(execute(toolInput()), { message: 'FORBIDDEN' });
  assert.equal(reads, 0);
  assert.equal(requests.length, 1);
});

test('no implicit tools; invalid, incomplete or duplicate calls never run; errors do not become messages', async t => {
  const cases = [[call('x')], [call('x', 0, '{')], [call('x'), call('x', 1)],
    [call('x')], [call('x')], [{ ...call('x'), function: { name: 'unknown', arguments: '{}' } }], [call('x')]];
  const { requests, profile } = await fixture(t, (res, i) => replyStream(res,
    packet({ tool_calls: cases[i - 1] }, i === 4 ? 'length' : i === 5 ? 'stop' : 'tool_calls')));
  let reads = 0;
  const execute = createResponder(profile, undefined, undefined, [reader(() => { reads++; throw Error('private-fault'); })]);
  for (let i = 0; i < cases.length; i++) {
    await assert.rejects((i ? execute : createResponder(profile))(toolInput()), {
      message: i === 3 ? 'OUTPUT_LIMIT' : 'INCOMPLETE',
    });
    assert.equal(reads, Number(i === cases.length - 1));
    assert.equal(requests.length, i + 1);
  }
  assert.ok(!requests[0].body.tools);
  assert.doesNotMatch(JSON.stringify(requests), /private-fault/);
});

test('reader cancellation and authorization changes prevent the next POST', { timeout: 7000 }, async t => {
  const { requests, profile } = await fixture(t, (res, i, body) => replyStream(res, body.messages.length > 2 ? frame('ok', 'stop') :
    packet({ reasoning_content: 'private-state', tool_calls: [call('x')] }, 'tool_calls')));
  const ctrl = new AbortController();
  const run = read => createResponder(profile, undefined, undefined, [reader(read)]);
  await assert.rejects(run(() => { ctrl.abort(); return new Promise(() => {}); })(toolInput(ctrl.signal)), { message: 'ABORTED' });
  assert.equal(await run(() => 'x'.repeat(4096))(toolInput()), 'ok');
  assert.ok(requests[2].body.messages.at(-1).content.includes('x'.repeat(4096)));
  await assert.rejects(run(() => { profile.revoke(); return 'private-value'; })(toolInput()), { message: 'FORBIDDEN' });
  assert.equal(requests.length, 4);
  assert.doesNotMatch(JSON.stringify(requests.filter((_, i) => i !== 2)), /private-/);
});


test('concurrent runs may reuse tool IDs without sharing reasoning', { timeout: 7000 }, async t => {
  const { requests, profile } = await fixture(t, (res, _, { messages }) => {
    const user = messages[1].content;
    replyStream(res, messages.length === 2
      ? packet({ reasoning_content: `private-${user}`, tool_calls: [call('same')] }, 'tool_calls')
      : frame(user, 'stop'));
  });
  const barrier = Promise.withResolvers();
  let reads = 0;
  const execute = createResponder(profile, undefined, undefined, [reader(async () => {
    if (++reads === 2) barrier.resolve();
    await barrier.promise;
    return 'fixture';
  })]);
  const users = ['left', 'right'];
  assert.deepEqual(await Promise.all(users.map(user => execute(toolInput(undefined, user)))), users);
  assert.equal(requests.length, 4);
  for (const { body: { messages } } of requests.slice(2)) {
    assert.equal(messages[2].reasoning_content, `private-${messages[1].content}`);
  }
});

for (const action of ['retry', 'forget', 'deny', 'capacity', 'single-user']) {
  test(`ink: ${action} binds only one result to a durable turn and never survives reopen`, async t => {
    let reads = 0;
    const { profile, requests } = await fixture(t, (res, i) => replyStream(res, i === 1
      ? toolReply(call('keep'), call('private', 1)) : frame('final', 'stop')));
    const run = createResponder(profile, undefined, undefined, [reader(() => ++reads === 1 ? 'SELECTED_TEXT' : 'OTHER_TEXT')]);
    const root = await mkdtemp(join(tmpdir(), 'fold-ink-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const dir = join(root, 'topic');
    let controller = new AbortController();
    const ink = { capacity: action === 'capacity' ? 1 : 4096, adjacentUser: action !== 'single-user',
      mark_history: ({ callId, tool }) => callId === 'keep' && tool === 'peek',
      resend: () => action !== 'deny' };
    const binding = { bindRun: () => ({ execute: run, revoked: controller.signal, ink }) };
    const history = await openHistory(dir);
    const finish = history.finish;
    let fail = true;
    const session = createSession({ ...history, get revision() { return history.revision; },
      async finish(...args) {
        if (fail) { fail = false; throw new Error('DISK'); }
        await finish(...args);
      } }, undefined, binding);
    t.after(() => session.close());
    const send = (s, revision) => s.send({ user: 'same', requestId: randomUUID(), revision });
    const { runId } = await send(session, 0);
    await t.waitFor(() => assert.equal(session.snapshot().live?.phase, 'unsaved'));
    assert.equal((await send(session, 1)).error, 'UNSAVED');
    assert.doesNotMatch(JSON.stringify(session.snapshot()), /SELECTED_TEXT|OTHER_TEXT/);
    if (action === 'forget') { controller.abort(); controller = new AbortController(); }
    assert.equal(await session.retry(runId), true);
    assert.equal(session.retry(runId), false);
    assert.equal(requests.length, 2);
    await send(session, 2);
    await t.waitFor(() => assert.equal(session.snapshot().live, null));
    const rows = requests[2].body.messages;
    const expected = action === 'retry' ? 1 : 0;
    assert.equal(JSON.stringify(rows).match(/SELECTED_TEXT/g)?.length ?? 0, expected);
    assert.doesNotMatch(JSON.stringify(rows), /OTHER_TEXT|tool_calls|tool_call_id/);
    assert.deepEqual(rows.filter(r => r.name !== 'threadfold_ink').map(r => r.content).slice(1), ['same', 'final', 'same']);
    if (expected) {
      assert.equal(rows.at(-2).name, 'threadfold_ink');
      assert.deepEqual(rows.slice(-3).map(row => row.role), ['assistant', 'user', 'user']);
    }
    assert.equal(reads, 2);
    await session.close();
    assert.doesNotMatch(await readFile(join(dir, 'history.json'), 'utf8'), /SELECTED_TEXT|OTHER_TEXT/);
    const reopened = createSession(await openHistory(dir), undefined, binding);
    t.after(() => reopened.close());
    await send(reopened, 4);
    await t.waitFor(() => assert.equal(reopened.snapshot().live, null));
    assert.doesNotMatch(JSON.stringify(requests[3].body), /SELECTED_TEXT|OTHER_TEXT/);
  });
}

async function lifecycle(t, reply, continuations, readers = [], revoked, fold) {
  const { profile, requests } = await fixture(t, reply);
  const root = await mkdtemp(join(tmpdir(), 'fold-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(root, 'topic');
  const execute = createResponder(profile, undefined, undefined, readers, fold);
  const drafts = [];
  const session = createSession(await openHistory(dir), event => {
    if (event.type === 'text') drafts.push(session.snapshot().live.text);
  }, { bindRun: () => ({ execute, continuations, revoked }) });
  t.after(() => session.close());
  const { runId } = await session.send({ requestId: randomUUID(), user: 'start', revision: 0 });
  const idle = () => t.waitFor(() => assert.equal(session.snapshot().live, null));
  return { session, runId, requests, idle, drafts, dir };
}

test('tool batch + steering + explicit continuation share one POST after both results', { timeout: 8000 }, async t => {
  const gate = Promise.withResolvers();
  let reads = 0;
  const { session, runId, requests, idle, drafts, dir } = await lifecycle(t, (res, i) => {
    replyStream(res, i === 1 ? frame('draft') + packet({ tool_calls: [call('a'), call('b', 1)] }, 'tool_calls') : frame('final', 'stop'));
  }, 1, [reader(async () => { reads++; await gate.promise; return `result-${reads}`; })]);
  await t.waitFor(() => assert.equal(reads, 1));
  const input = { runId, inputId: randomUUID(), user: 'correction' };
  const ack = session.steer(input);
  assert.equal(ack.accepted, true);
  assert.equal(session.steer(input), ack);
  assert.equal(session.steer({ ...input, user: 'other' }).error, 'CONFLICT');
  assert.equal(session.steer({ ...input, runId: randomUUID() }).error, 'STALE');
  assert.equal(session.requestContinuation(runId), true);
  assert.equal((await session.send({ requestId: randomUUID(), user: 'next', revision: 1 })).error, 'BUSY');
  assert.equal(requests.length, 1);
  gate.resolve();
  assert.deepEqual(await ack.delivery, { delivered: true });
  await idle();
  assert.equal(requests.length, 2);
  assert.equal(reads, 2);
  const rows = requests[1].body.messages;
  assert.deepEqual(rows.slice(-3).map(m => m.role), ['tool', 'tool', 'user']);
  assert.deepEqual(rows.filter(m => m.role === 'user').map(m => m.content), ['start', 'correction']);
  assert.equal(drafts.at(-1), 'final');
  assert.equal(session.snapshot().turns[0].assistant, 'final');
  assert.doesNotMatch(await readFile(join(dir, 'history.json'), 'utf8'), /correction|draft|result-/);
});

test('no implicit continuation; explicit non-tool budget is single-use and cannot renew itself', async t => {
  for (const budget of [undefined, 1]) {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const { session, runId, requests, idle } = await lifecycle(t, (res, i) => {
      if (i === 1) first.resolve(res);
      else if (i === 2) second.resolve(res);
      else replyStream(res, frame('extra', 'stop'));
    }, budget);
    const res = await first.promise;
    assert.equal(session.requestContinuation(runId), !!budget);
    if (!budget) assert.equal(session.steer({ runId, inputId: randomUUID(), user: 'not allowed' }).error, 'FORBIDDEN');
    replyStream(res, frame('candidate', 'stop'));
    if (budget) {
      const next = await second.promise;
      assert.equal(session.requestContinuation(runId), false);
      replyStream(next, frame('done', 'stop'));
    }
    await idle();
    assert.equal(requests.length, budget ? 2 : 1);
    assert.equal(session.snapshot().turns[0].assistant, budget ? 'done' : 'candidate');
  }
});

test('revocation and stop return undelivered steering without authorizing a new POST', async t => {
  for (const revoke of [false, true]) {
    const controller = new AbortController();
    const entered = Promise.withResolvers();
    const { session, runId, requests, idle } = await lifecycle(t, () => entered.resolve(), 1, [], controller.signal);
    await entered.promise;
    const ack = session.steer({ runId, inputId: randomUUID(), user: 'refund' });
    if (revoke) controller.abort(); else assert.equal(session.stop(runId), true);
    assert.equal(session.requestContinuation(runId), false);
    assert.deepEqual(await ack.delivery, { delivered: false, user: 'refund' });
    await idle();
    assert.equal(session.snapshot().turns[0].status, 'cancelled');
    assert.equal(requests.length, 1);
  }
});

test('steering cancelled in flight is indeterminate, never silently retried', { timeout: 6000 }, async t => {
  const first = Promise.withResolvers(), sent = Promise.withResolvers();
  const { session, runId, requests, idle } = await lifecycle(t, (res, i) => {
    if (i === 1) first.resolve(res); else sent.resolve();
  }, 1);
  const res = await first.promise;
  const ack = session.steer({ runId, inputId: randomUUID(), user: 'in-flight' });
  replyStream(res, frame('candidate', 'stop'));
  await sent.promise;
  session.stop(runId);
  await idle();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.messages.at(-1).content, 'in-flight');
  assert.deepEqual(await ack.delivery, { delivered: null, user: 'in-flight' });
});

for (const large of [false, true]) {
  test(large ? 'long steering survives the wire' : 'steering never bypasses empty calls', { timeout: 6000 }, async t => {
    const first = Promise.withResolvers();
    const { session, runId, requests, idle } = await lifecycle(t, (res, i) => {
      if (i === 1) first.resolve(res); else replyStream(res, frame('final', 'stop'));
    }, 1);
    const res = await first.promise;
    const user = large ? '海'.repeat(5000) : 'correct';
    const ack = session.steer({ runId, inputId: randomUUID(), user });
    replyStream(res, frame('candidate', large ? 'stop' : 'tool_calls'));
    await idle();
    if (large) {
      assert.equal(requests.length, 2);
      assert.equal(requests[1].body.messages.at(-1).content, user);
      assert.equal(session.snapshot().turns[0].status, 'completed');
      assert.equal((await ack.delivery).delivered, true);
      return;
    }
    assert.equal(requests.length, 1);
    assert.equal(session.snapshot().turns[0].status, 'failed');
    assert.deepEqual(await ack.delivery, { delivered: false, user });
  });
}

test('plain hop cannot donate private fields to a later tool batch', { timeout: 6000 }, async t => {
  const first = Promise.withResolvers();
  const { session, runId, requests, idle } = await lifecycle(t, (res, i) => {
    if (i === 1) first.resolve(res);
    else if (i === 2) replyStream(res, packet({ reasoning_content: 'own', tool_calls: [call('c')] }, 'tool_calls'));
    else replyStream(res, frame('final', 'stop'));
  }, 1, [reader(() => 'result')]);
  const res = await first.promise;
  assert.equal(session.requestContinuation(runId), true);
  replyStream(res, packet({ reasoning_content: 'earlier', content: 'candidate' }, 'stop'));
  await idle();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].body.messages.find(row => row.tool_calls)?.reasoning_content, 'own');
});

test('fold: reject missing, reordered or substituted receipts before and after Pi conversion', async t => {
  const { profile } = await fixture(t, () => assert.fail());
  const run = createToolRun(bindAbilities([reader(() => 'ok')], profile), profile);
  const calls = [call('a'), call('b', 1)];
  const message = { role: 'assistant', stopReason: 'toolUse', rawStopReason: 'tool_calls',
    content: calls.map(({ id }) => ({ type: 'toolCall', id, name: 'peek', arguments: {} })) };
  run.capture({ choices: [{ delta: { tool_calls: calls } }] });
  run.accept(message, true);
  const [a, b] = calls.map(({ id }) => ({ role: 'toolResult', toolCallId: id, toolName: 'peek', content: [{ text: id }] }));
  run.result(a); run.result(b);
  for (const rows of [[a], [b, a], [a, { ...b }]]) assert.throws(() => run.project([message, ...rows]), /INVALID_TOOL_RUN/);
  const wire = calls.map(({ id }) => ({ role: 'tool', tool_call_id: id, content: id }));
  const restore = rows => run.restore({ messages: [{ role: 'assistant', tool_calls: calls }, ...rows] });
  restore(wire);
  for (const rows of [wire.slice(1), wire.toReversed(), [wire[0], { ...wire[1], content: 'forged' }]]) {
    assert.throws(() => restore(rows), /INVALID_TOOL_RUN/);
  }
});

test('fold: evidence withdrawn after retirement blocks the next POST', async t => {
  const { profile, requests } = await fixture(t, (res, hop) => replyStream(res,
    hop <= 3 ? toolReply(call('c' + hop)) : frame('unexpected', 'stop')));
  let reads = 0;
  const execute = createResponder(profile, undefined, undefined, [reader(() => { reads++; return 'x'.repeat(120); })],
    { thresholdBytes: 50, resolve: () => reads < 3 ? { summary: 'known:v1' } : undefined });
  await assert.rejects(execute(toolInput()), /INCOMPLETE/);
  assert.equal(requests.length, 3);
  assert.equal(reads, 3);
});

test('fold: A/A and repeated retirement keep latest steering in place without replay or disk leakage', async t => {
  const sizes = [];
  for (const enable of [false, false, true]) {
    const gate = Promise.withResolvers();
    let reads = 0;
    const { session, runId, requests, idle, dir } = await lifecycle(t, (res, i) => {
      replyStream(res, i <= 4 ? toolReply(call(`c${i}`)) : frame('final', 'stop'));
    }, 1, [reader(async () => { reads++; await gate.promise; return 'x'.repeat(500); })], undefined,
    enable ? { thresholdBytes: 400, resolve: ({ callIds }) => ({ summary: `verified:${callIds[0]}` }) } : undefined);
    await t.waitFor(() => assert.equal(reads, 1));
    const ack = session.steer({ runId, user: 'retain-me', inputId: randomUUID() });
    assert.equal(ack.accepted, true);
    gate.resolve();
    await idle();
    assert.deepEqual(await ack.delivery, { delivered: true });
    assert.equal(requests.length, 5);
    assert.equal(reads, 4);
    assert.equal(session.snapshot().turns[0].assistant, 'final');
    const rows = requests.at(-1).body.messages;
    assert.deepEqual(rows.filter(r => r.role === 'user').map(r => r.content), ['start', 'retain-me']);
    if (enable) assert.deepEqual(rows.slice(2, 6).map(r => r.content), ['verified:c1', 'retain-me', 'verified:c2', 'verified:c3']);
    assert.doesNotMatch(await readFile(join(dir, 'history.json'), 'utf8'), /verified:|retain-me|xxx/);
    sizes.push(requests.map(r => Buffer.byteLength(JSON.stringify(r.body))));
  }
  assert.deepEqual(sizes[0], sizes[1]);
  assert.ok(Math.max(...sizes[2]) < Math.max(...sizes[0]));
  t.diagnostic(`A/A/B request bytes: ${JSON.stringify(sizes)}`);
});

for (const mode of ['threshold', 'todo', 'both', 'signed', 'reuse', 'disabled', 'mixed']) {
  test(`fold: ${mode} preserves exact ordered groups and never renews retired IDs`, async t => {
    const { requests, profile } = await fixture(t, (res, hop) => replyStream(res,
      hop === 1 ? packet({ ...(mode === 'mixed' ? { content: 'keep decision' } : {}),
        tool_calls: [{ ...call('a'), ...(mode === 'signed' ? { thought_signature: 'seal' } : {}) }, call('b', 1)] }, 'tool_calls') :
      hop === 2 ? toolReply(call('c')) : hop === 3 && mode === 'reuse' ? toolReply(call('a')) : frame('final', 'stop')));
    let reads = 0;
    const reports = [];
    const fold = { thresholdBytes: mode === 'todo' ? 99999 : 1,
      resolve: ({ runId, callIds }) => {
        assert.equal(runId, 'r');
        assert.deepEqual(callIds, ['a', 'b']);
        return { settled: ['both', 'todo'].includes(mode), summary: 'src:42@v1 verified' };
      } };
    const execute = createResponder(profile, undefined, row => reports.push(row),
      [reader(() => `fixture-${++reads}` + 'x'.repeat(320))], mode === 'disabled' ? undefined : fold);
    if (mode === 'reuse') await assert.rejects(execute(toolInput()), /INCOMPLETE/);
    else assert.equal(await execute(toolInput()), 'final');
    const ids = rows => rows.filter(row => row.role === 'tool').map(row => row.tool_call_id);
    assert.equal(requests.length, 3);
    assert.equal(reads, 3);
    assert.deepEqual(ids(requests[1].body.messages), ['a', 'b']);
    const rows = requests[2].body.messages;
    const keep = ['signed', 'mixed', 'disabled'].includes(mode);
    assert.deepEqual(ids(rows), keep ? ['a', 'b', 'c'] : ['c']);
    assert.equal(JSON.stringify(rows).split('src:42@v1').length, keep ? 1 : 2);
    if (mode === 'signed') assert.equal(rows.find(row => row.tool_calls).tool_calls[0].thought_signature, 'seal');
    if (!keep) {
      assert.equal(reports[2].foldedGroups, 1);
      assert.equal(reports[2].requestBytes, Buffer.byteLength(JSON.stringify(requests[2].body)));
      assert.doesNotMatch(JSON.stringify(rows), /fixture-[12]/);
    }
  });
}

test('eighth tool batch can finish; a ninth cannot execute or unlock another POST', async t => {
  const { requests, profile } = await fixture(t, (res, i) => replyStream(res,
    packet({ tool_calls: [call(`id-${i}`)] }, 'tool_calls')));
  let reads = 0;
  const execute = createResponder(profile, undefined, undefined, [reader(() => { reads++; return 'x'; })]);
  await assert.rejects(execute(toolInput()), { message: 'INCOMPLETE' });
  assert.equal(requests.length, 9);
  assert.equal(reads, 8);
});

test('Vision image blocks serialize into OpenAI image_url data URIs across history and live turn', async t => {
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const { requests, profile } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.end(frame('已识别图片', 'stop') + 'data: [DONE]\n\n');
  });
  const dir = await mkdtemp(join(tmpdir(), 'tf-vision-'));
  const path = join(dir, 'topic');
  const session = createSession(await openHistory(path), undefined, createResponder(profile, createPrompt({ system: 'Vision role' })), 4000);
  t.after(async () => {
    await session.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const ack = await session.send({
    requestId: randomUUID(),
    revision: 0,
    user: '这张图里有什么？',
    images: [{ name: 'dot.png', mimeType: 'image/png', data: pngBase64 }],
  });
  assert.ok(ack.runId);
  await t.waitFor(() => assert.equal(session.snapshot().live, null), { interval: 5, timeout: 4500 });
  const reopened = await openHistory(path);
  const turn = reopened.read().turns[0];
  assert.equal(turn.status, 'completed');
  assert.equal(turn.assistant, '已识别图片');
  assert.equal(turn.images.length, 1);
  assert.equal(turn.images[0].mimeType, 'image/png');
  assert.deepEqual(requests[0].body.messages[1].content, [
    { type: 'text', text: '这张图里有什么？' },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } },
  ]);
});

test('vision: a new capability can displace recall but never an image or the original question', async t => {
  const pack = { ...reader(() => 'unused'), loaded: false };
  pack.readers[0].description = '字'.repeat(2400);
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res,
    i === 1 ? toolReply(ability('a', 'load', 'notes')) : frame('ok', 'stop')));
  const snapshot = () => ({ tail: 'required', optional: 'recall' + 'y'.repeat(1100) });
  const input = toolInput();
  const image = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
  input.history.turns.at(-1).images = [image];
  const original = structuredClone(input.history);
  assert.equal(await createResponder(profile, { snapshot }, undefined, [pack])(input), 'ok');
  assert.deepEqual(input.history, original);
  assert.equal(requests.length, 2);
  for (const [i, { body }] of requests.entries()) {
    const blocks = body.messages[1].content;
    assert.equal(blocks.length, 2);
    assert.match(blocks[0].text, /^go.*required/s);
    assert.equal(blocks[0].text.includes('recall'), i === 0);
    assert.deepEqual(blocks[1], { type: 'image_url', image_url: { url: `data:image/png;base64,${image.data}` } });
  }
});

test('Forge: load, query, retire; independent unbound responder sees no project', async t => {
  const { forgePack } = await import('../experiments/forge-pack.mjs');
  let reads = 0;
  const pack = forgePack({ projectId: 'alpha', todo: '55', goal: 'inspect', constraints: 'read only', scope: 'kernel',
    signal: new AbortController().signal, snapshot: () => { reads++; return facts; } }, {
    version: 'v3', targets: [['fn', { path: 'a.mjs', name: 'total' }]],
    files: [['a.mjs', '\nexport function total({count}) {}'], ['b.mjs', "import {total} from './a.mjs'; total({units:2})"]],
  });
  const query = { ...call('q'), function: { name: 'forge_query', arguments: JSON.stringify({ ref: 'fn', view: 'missing' }) } };
  const { profile, requests } = await fixture(t, (res, i) => replyStream(res, [
    toolReply(ability('l', 'load', 'forge')), toolReply(query), toolReply(ability('u', 'unload', 'forge')), frame('ok', 'stop'), frame('other', 'stop'),
  ][i - 1]));
  assert.equal(await createResponder(profile, undefined, undefined, [pack])(toolInput()), 'ok');
  assert.deepEqual(requests.map(names), [['vability'], ['forge_query','vability'], ['forge_query','vability'], ['vability']]);
  const result = requests[2].body.messages.at(-1);
  assert.equal(result.role, 'tool');
  assert.equal(result.tool_call_id, 'q');
  assert.deepEqual(JSON.parse(result.content).candidates, [{ file: 'b.mjs', line: 1, missing: ['count'] }]);
  assert.equal(await createResponder(profile)(toolInput()), 'other');
  assert.doesNotMatch(JSON.stringify(requests[4].body), /forge_query|b\.mjs|vability/);
  assert.equal(reads, 1);
});
