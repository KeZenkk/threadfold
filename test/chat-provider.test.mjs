import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chatProvider } from '../runtime/chat-provider.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { openVcpResources } from '../runtime/adapters/vcp-resources.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createResponder } from '../runtime/agent.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';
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
    reply(res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const config = { baseUrl, modelId: 'fixture-chat', contextWindow: 4096, maxTokens: 64, temperature: 0 };
  const profile = createModelProfile(config, 'test-only');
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
    messages: [{ role: 'user', content: '你好' }], max_tokens: 64, temperature: 0 });
});

for (const status of [307, 401, 429, 503]) {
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

for (const [type, failureCode] of [['text/html', 'INVALID_STREAM'], ['text/event-stream', 'STREAM_LIMIT']]) {
  test(`bound response: ${failureCode}`, { timeout: 6000 }, async t => {
    const { start, requests } = await fixture(t, res => {
      res.writeHead(200, { 'content-type': type });
      res.end(frame('DO_NOT_ECHO' + 'x'.repeat(type === 'text/html' ? 0 : 2 ** 21), 'stop'));
    });
    const { stream, failure } = start();
    const events = await drain(stream, 'error');
    assert.equal(requests.length, 1);
    assert.equal(failure(), failureCode);
    assert.doesNotMatch(JSON.stringify(events), /DO_NOT_ECHO|test-only/);
  });
}

test('Session → Pi → HTTP: stable prefix, one user, no failed group or SDK usage on disk', { timeout: 10000 }, async t => {
  const { requests, profile } = await fixture(t, (res, index) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (index === 2) return res.end(frame('partial-secret', 'length') + 'data: [DONE]\n\n');
    res.end(frame('答') + frame(String(index), 'stop') + 'data: [DONE]\n\n');
  });
  const dir = await mkdtemp(join(tmpdir(), 'threadfold-chat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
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
  assert.doesNotMatch(disk, /usage|partial-secret|test-only|Bearer/);
  assert.deepEqual(JSON.parse(disk).turns.map(t => [t.status, t.assistant]),
    [['completed', '答1'], ['failed', undefined], ['completed', '答3']]);
});

test('budget keeps whole recent turns; invalid, aborted and revoked requests never reach server', { timeout: 6000 }, async t => {
  const { requests, profile } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame('ok', 'stop') + 'data: [DONE]\n\n');
  });
  const runId = randomUUID();
  const input = { runId, signal: AbortSignal.timeout(4000), delta() {}, history: { turns: [
    { status: 'completed', user: 'old', assistant: '旧'.repeat(1800) },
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
  await assert.rejects(respond(input), /CONTEXT_LIMIT/);
  assert.equal(requests.length, 1);
});

const tray = text => `<---VCP记忆思维区Start--->${text}<---VCP记忆思维区End--->`;

test('two Session turns: stable system, transient data only on the current user, raw disk history', { timeout: 10000 }, async t => {
  const { requests, profile } = await fixture(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame('答{{Time}}', 'stop') + 'data: [DONE]\n\n');
  });
  const dir = await mkdtemp(join(tmpdir(), 'threadfold-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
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

test('wrong run never resolves a prompt; oversized tray and revoked resource never dispatch', async t => {
  const { requests, profile } = await fixture(t, res => res.end());
  const lifetime = new AbortController();
  let reads = 0;
  const resources = { signal: lifetime.signal, async read() { reads++; return 'x'.repeat(4000); } };
  const run = createResponder(profile, createPrompt({ system: 'A' + tray('{{VarBig}}'), resources }));
  const runId = randomUUID();
  const input = { runId, signal: AbortSignal.timeout(4000), delta() {},
    history: { turns: [{ status: 'pending', runId, user: 'test' }] } };
  await assert.rejects(run({ ...input, runId: randomUUID() }), /INVALID_PREFIX/);
  assert.equal(reads, 0);
  await assert.rejects(run(input), /CONTEXT_LIMIT/);
  lifetime.abort();
  await assert.rejects(run(input), /FORBIDDEN/);
  assert.equal(reads, 1);
  assert.equal(requests.length, 0);
});

async function roleFiles(t) {
  const root = await mkdtemp(join(tmpdir(), 'threadfold-role-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  t.after(() => rm(dir, { recursive: true, force: true }));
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
  t.after(() => rm(dir, { recursive: true, force: true }));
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
  t.after(() => rm(dir, { recursive: true, force: true }));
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
  }
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[1].body.messages[2], { role: 'assistant', content: 'OK' });
  assert.deepEqual(reports.map(r => r.outcome), ['completed', 'completed', 'failed', 'failed']);
  assert.doesNotMatch(JSON.stringify({ chunks, reports, requests }) +
    await readFile(join(path, 'history.json'), 'utf8'), /private-fixture/);
});
