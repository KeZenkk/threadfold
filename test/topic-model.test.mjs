import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once, EventEmitter } from 'node:events';
import { modelBridge } from '../desktop/model-bridge.mjs';
import { topicSessions } from '../runtime/topic-sessions.mjs';
import { createServer } from 'node:http';
import { createTopicModel } from '../desktop/topic-model.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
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

async function authorizedPanel(t, profile, dependencies = {}, modelRoot) {
  // Windows runners may expose TEMP via an alias; the profile store requires a canonical root.
  const root = await mkdtemp(join(await realpath(tmpdir()), 'fold-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const row = { scope: 'chat', agentId: randomUUID(), id: randomUUID(), name: 'fixture' };
  const registry = {
    select: () => row,
    listAgents: () => [{ id: row.agentId, name: 'fixture' }],
    listTopics: () => [row],
  };
  const topics = new Map(), handlers = new Map();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key),
  });
  const url = 'file:///main.html';
  const wc = Object.assign(new EventEmitter(), { mainFrame: { url }, isDestroyed: () => false, getURL: () => url, send() {} });
  const win = Object.assign(new EventEmitter(), { webContents: wc, isDestroyed: () => false,
    contentView: { addChildView() {}, removeChildView() {} } });
  const panel = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler() {},
    session: { webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {} },
    loadURL(page) { this.mainFrame.url = page; }, close() { this.emit('destroyed'); } });
  class WebContentsView { webContents = panel; setBackgroundColor() {} setVisible() {} }
  const dialog = { showMessageBox: async () => ({ response: 1 }) };
  const safeStorage = { isEncryptionAvailable: () => false };
  const executorFor = modelBridge({ ipcMain, WebContentsView, dialog, bindZoom() {}, safeStorage, ...dependencies },
    win, url, root, registry, topics, modelRoot);
  const history = await openHistory(join(root, 'topic'));
  const pool = topicSessions(root, registry, topics, () => {}, async () => history, executorFor);
  t.after(() => pool.close());
  await pool.directory.select(row.agentId, row.id);
  const session = topics.get(row.scope);
  const event = sender => ({ sender, senderFrame: sender.mainFrame });
  assert.deepEqual(await handlers.get('fold:configure')(event(wc), row.scope), { ok: true });
  assert.deepEqual(await handlers.get('fold:setup')(event(panel), {
    op: 'apply', config: profile('one').config, key: 'fixture', system: '',
    remember: false, rememberKey: false, suggestTitle: false, retrieval: false, search: false,
  }), { ok: true });
  const setup = (request, sender = panel) => handlers.get('fold:setup')(event(sender), request);
  const webTools = (request, sender = wc) => handlers.get('fold:web-tools')(event(sender), request);
  return { wc, session, history, root, dialog, setup, executorFor, row, win, handlers, webTools };
}

test('desktop policy admits steering and defers a preference change until the answer completes', { timeout: 8000 }, async t => {
  const first = Promise.withResolvers();
  const { requests, profile } = await loopback(t, (res, i) => {
    if (i === 1) first.resolve(res);
    else res.end(frame('final', 'stop') + done);
  });
  const prefs = { 'threadfold.harness.executionMode': 'guided', 'threadfold.harness.maxContinuations': '1',
    'threadfold.harness.inkHandoff': 'session' };
  let changed;
  const { executorFor, row, session, win, handlers } = await authorizedPanel(t, profile, {
    getPreferences: () => prefs,
    onPreferenceChange(fn) { changed = fn; return () => { changed = undefined; }; },
  });
  const { bindRun } = executorFor(row);
  const before = bindRun();
  assert.equal(before.continuations, 1);
  assert.equal(before.ink.capacity, 16 * 1024);
  const { runId } = await session.send({ requestId: randomUUID(), revision: 0, user: 'first' });
  const response = await first.promise;
  const ack = session.steer({ runId, inputId: randomUUID(), user: 'correction' });
  assert.equal(ack.accepted, true);
  prefs['threadfold.harness.executionMode'] = 'chat';
  changed();
  prefs['threadfold.harness.inkHandoff'] = 'off';
  changed();
  assert.equal(bindRun().ink, before.ink);
  assert.equal(before.revoked.aborted, false);
  response.end(frame('draft', 'stop') + done);
  assert.deepEqual(await ack.delivery, { delivered: true });
  await t.waitFor(() => assert.equal(session.activeRunId, undefined));
  assert.equal(requests[1].messages.at(-1).content, 'correction');
  assert.equal(session.snapshot().turns[0].assistant, 'final');
  assert.deepEqual(Object.keys(bindRun()).sort(), ['execute', 'mode', 'revoked']);
  prefs['threadfold.harness.executionMode'] = 'autonomous';
  prefs['threadfold.harness.maxContinuations'] = '12';
  changed();
  assert.equal(bindRun().continuations, 12);
  win.emit('closed');
  assert.equal(changed, undefined);
  assert.equal(handlers.has('fold:web-tools'), false);
});

test('forget key cancels active and pending inheritance, keeping the public service', { timeout: 8000 }, async t => {
  const seen = Promise.withResolvers();
  const { requests, profile } = await loopback(t, res => { res.write(frame('partial', null)); seen.resolve(); });
  const { setup, executorFor, row, session, history } = await authorizedPanel(t, profile);
  const next = executorFor({ ...row, scope: 'sibling', id: randomUUID() });
  const pending = next.bindRun();
  assert.equal(pending.mode, 'inherit');
  await session.send({ requestId: randomUUID(), revision: history.revision, user: 'first' });
  await seen.promise;
  const baseUrl = profile('one').config.baseUrl;
  assert.deepEqual(await setup({ op: 'forgetKey', baseUrl }), { ok: true });
  assert.equal(pending.revoked.aborted, true);
  await assert.rejects(pending.execute(input('late')));
  await t.waitFor(() => assert.equal(session.activeRunId, undefined));
  assert.equal(history.read().turns[0].status, 'cancelled');
  const data = await setup({ op: 'init' });
  assert.deepEqual(data.temporary, []);
  assert.equal(data.providers.find(p => p.baseUrl === baseUrl).ready, false);
  assert.equal(data.active, false);
  assert.equal(next.bindRun().mode, 'offline');
  assert.equal(requests.length, 1);
});

test('offline decision at admission cannot turn into a later online request', async t => {
  const { requests, profile } = await loopback(t, res => res.end(frame('unexpected', 'stop') + done));
  const { setup, executorFor, row } = await authorizedPanel(t, profile);
  await setup({ op: 'clear' });
  const next = executorFor({ ...row, scope: 'sibling', id: randomUUID() });
  const pending = next.bindRun();
  assert.equal(pending.mode, 'offline');
  assert.deepEqual(await setup({ op: 'apply', config: profile('one').config, key: 'fixture', system: '',
    remember: false, rememberKey: false, suggestTitle: false, retrieval: false, search: false }), { ok: true });
  assert.equal(await pending.execute(input('offline')), '离线回声 · offline');
  assert.equal(requests.length, 0);
});

test('trusted web tools keep secrets in the main process and rebuild approved packs when keys change', async t => {
  const { requests, profile } = await loopback(t, res => res.end(frame('answer', 'stop') + done));
  for (const name of ['THREADFOLD_BRAVE_SEARCH_KEY', 'THREADFOLD_URL_FETCH']) {
    const original = process.env[name];
    delete process.env[name];
    t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original; });
  }
  let stored;
  const safeStorage = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'test',
    encryptString(value) { stored = value; return Buffer.from('opaque'); },
    decryptString: t.mock.fn(bytes => { assert.equal(bytes.toString(), 'opaque'); return stored; }) };
  const options = { safeStorage, getPreferences: () => ({
    'threadfold.harness.urlFetch': 'ask', 'threadfold.harness.abilityLoading': 'eager',
  }) };
  const { webTools, setup, executorFor, row, root, win } = await authorizedPanel(t, profile, options);
  const status = { op: 'status' }, clear = { op: 'clearBraveKey' };
  const empty = { braveConfigured: false, source: 'none', encryptionAvailable: true };
  assert.deepEqual(await webTools(status, { mainFrame: {} }), { error: '请求未获授权。' });
  assert.deepEqual(await webTools(status), empty);
  const set = { op: 'setBraveKey', key: ' synthetic-search-key ', persist: true };
  assert.deepEqual(await webTools(set), { error: '请求未获授权。' });
  for (const key of [null, 'short', 'line\nbreak', 'embedded space', 'abc\x00defgh', 'a'.repeat(257)]) {
    assert.deepEqual(await setup({ ...set, key }), { error: '请输入有效的单行搜索密钥（不含空格）。' });
  }
  assert.equal(requests.length, 0);
  const encrypted = { braveConfigured: true, source: 'encrypted', encryptionAvailable: true };
  assert.deepEqual(await setup(set), { ok: true, ...encrypted });
  assert.deepEqual(JSON.parse(stored), { baseUrl: 'https://api.search.brave.com/v1', key: set.key.trim() });
  await executorFor(row).bindRun().execute(input('tools'));
  assert.deepEqual(requests[0].tools.map(x => x.function.name).sort(), ['vability', 'web_fetch', 'web_search']);
  assert.doesNotMatch(JSON.stringify(requests), /synthetic-search-key/);
  win.emit('closed');
  const next = await authorizedPanel(t, profile, options, root);
  assert.deepEqual(await next.webTools(status), encrypted);
  assert.deepEqual(await next.setup({ op: 'braveStatus' }), encrypted);
  assert.equal(safeStorage.decryptString.mock.callCount(), 1);
  assert.deepEqual(await next.webTools(clear), empty);
  await next.executorFor(next.row).bindRun().execute(input('after clear'));
  assert.deepEqual(requests[1].tools.map(x => x.function.name).sort(), ['vability', 'web_fetch']);
  assert.deepEqual(await next.setup({ ...set, persist: false }), { ok: true, ...encrypted, source: 'session' });
  assert.deepEqual(await next.setup(set), { ok: true, ...encrypted });
  assert.deepEqual(await next.setup({ op: 'clear' }), { ok: true });
  assert.deepEqual(await next.webTools(status), empty);
  const reopened = await authorizedPanel(t, profile, options, root);
  assert.deepEqual(await reopened.webTools(status), empty);
  process.env.THREADFOLD_BRAVE_SEARCH_KEY = 'env-fixture';
  assert.deepEqual(await reopened.webTools(status), { ...encrypted, source: 'env' });
});

test('desktop packs coexist; forgetting the provider cancels pending web approval', { timeout: 8000 }, async t => {
  const { requests, profile } = await loopback(t, (res, i) => {
    const name = i === 3 ? 'web_search' : 'vability';
    const args = i === 3 ? { query: 'public fixture' } : { action: 'load', ref: i === 1 ? 'web-search' : 'url-fetch' };
    const call = { index: 0, id: 'opt_' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } };
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] }) + '\n\n' + done);
  });
  const realFetch = globalThis.fetch;
  let external = 0;
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (new URL(url).hostname !== '127.0.0.1') { external++; throw new Error('network disabled'); }
    return realFetch(url, init);
  });
  const env = { THREADFOLD_BRAVE_SEARCH_KEY: 'synthetic-brave', THREADFOLD_URL_FETCH: '1' };
  const old = Object.keys(env).map(key => [key, process.env[key]]);
  let context;
  try {
    Object.assign(process.env, env);
    context = await authorizedPanel(t, profile);
  } finally {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const { session, history, dialog, setup } = context;
  const shown = Promise.withResolvers(), response = Promise.withResolvers();
  dialog.showMessageBox = async (_, options) => { shown.resolve(options); return response.promise; };
  await session.send({ requestId: randomUUID(), revision: history.revision, user: 'test tools' });
  const options = await shown.promise;
  assert.equal(options.defaultId, 0);
  assert.match(options.detail, /public fixture/);
  const { baseUrl } = profile('one').config;
  assert(options.detail.includes(baseUrl));
  assert.deepEqual(requests[2].tools.map(x => x.function.name).sort(), ['vability', 'web_fetch', 'web_search']);
  assert.deepEqual(await setup({ op: 'forgetKey', baseUrl }), { ok: true });
  response.resolve({ response: 1 });
  await t.waitFor(() => assert.equal(session.activeRunId, undefined));
  assert.equal(history.read().turns[0].status, 'cancelled');
  assert.equal(requests.length, 3);
  assert.equal(external, 0);
  assert.doesNotMatch(JSON.stringify({ options, requests }), /synthetic-brave/);
});

// Exercise the actual navigation handler and topic pool while begin is suspended.
for (const full of [false, true]) {
  test('main-frame refresh during begin: ' + (full ? 'disk full' : 'accepted'), { timeout: 8000 }, async t => {
    const { requests, profile } = await loopback(t, res => res.end(frame('unexpected', 'stop') + done));
    const { wc, session, history } = await authorizedPanel(t, profile);

    const gate = Promise.withResolvers();
    const begin = history.begin;
    t.mock.method(history, 'begin', async (...args) => {
      await gate.promise;
      if (full) throw Object.assign(new Error(), { code: 'ENOSPC' });
      return begin(...args);
    }, { times: 1 });
    const read = t.mock.method(history, 'read');
    const request = { revision: 0, requestId: randomUUID(), user: 'preserve me' };
    const ack = session.send(request);
    assert.equal(session.stop(session.activeRunId), false);
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    gate.resolve();
    const result = await ack;
    await t.waitFor(() => assert.equal(session.activeRunId, undefined));
    assert.equal(requests.length, 0);
    // Every executor (including offline, recall and tools) requires this snapshot.
    assert.equal(read.mock.callCount(), 0);
    if (full) {
      assert.deepEqual(result, { error: 'FULL' });
      assert.deepEqual(history.read().turns, []);
      assert.equal((await session.send(request)).status, 'pending');
      await t.waitFor(() => assert.equal(session.activeRunId, undefined));
      assert.equal(history.read().turns[0].assistant, '离线回声 · preserve me');
    } else {
      assert.equal(result.status, 'pending');
      assert.deepEqual(history.read().turns, [{ requestId: request.requestId, runId: result.runId,
        user: request.user, status: 'cancelled' }]);
    }
  });
}

test('VCP approval, ten distinct queries, late recall and context isolation after restart', { timeout: 12000 }, async t => {
  const { requests, profile } = await loopback(t, (res, n) => res.end(frame(n === 10 ? 'quoted MARK_10!' : 'ok', 'stop') + done));
  const { wc, session, history, root, dialog, setup } = await authorizedPanel(t, profile);
  const late = Promise.withResolvers();
  const queries = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    queries.push(JSON.parse(raw));
    res.setHeader('content-type', 'application/json');
    if (queries.length === 11) return late.resolve(res);
    res.end(JSON.stringify({ direct: [{ diary: 'fixture', text: 'MARK_' + queries.length + '!' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const request = { op: 'allowVcp', port: server.address().port, diary: 'fixture', token: 'read-fixture' };
  assert.ok((await setup(request, wc)).error);
  assert.ok((await setup({ ...request, url: 'elsewhere' })).error);
  dialog.showMessageBox = async () => ({ response: 0 });
  assert.equal((await setup(request)).sources.memory, null);
  dialog.showMessageBox = async (_, options) => {
    assert.doesNotMatch(JSON.stringify(options), /read-fixture/);
    return { response: 1 };
  };
  const granted = await setup(request);
  assert.equal(granted.sources.memory.port, request.port);
  assert.doesNotMatch(JSON.stringify(granted), /read-fixture/);
  assert.equal(queries.length, 0);
  const send = user => session.send({ requestId: randomUUID(), revision: history.revision, user });
  const idle = () => t.waitFor(() => assert.equal(session.activeRunId, undefined), { interval: 5, timeout: 3000 });
  for (let i = 1; i <= 10; i++) {
    await send('question-' + i);
    await idle();
    assert.equal(queries.length, i);
    assert.equal(queries.at(-1).query, 'question-' + i);
    assert.deepEqual(JSON.stringify(requests.at(-1)).match(/MARK_[0-9]+!/g), ['MARK_' + i + '!']);
  }
  assert.equal((await setup({ op: 'init' })).sources.memory.hits, 1);
  await send('in flight');
  const response = await late.promise;
  assert.equal((await setup({ op: 'forget' })).sources.memory, null);
  response.end(JSON.stringify({ direct: [{ diary: 'fixture', text: 'late' }] }));
  await idle();
  assert.equal(history.read().turns.at(-1).status, 'cancelled');
  await send('fresh');
  await idle();
  assert.equal(requests.length, 11);
  assert.equal(queries.length, 11);
  assert.deepEqual(requests.at(-1).messages.slice(1), [{ role: 'user', content: 'fresh' }]);
  assert.doesNotMatch(JSON.stringify(requests), /read-fixture/);
  const reopened = await openHistory(join(root, 'topic'));
  assert.deepEqual(JSON.stringify(reopened.read()).match(/MARK_[0-9]+!/g), ['MARK_10!']);
  assert.doesNotMatch(JSON.stringify(reopened.read()), /read-fixture/);
  const next = createTopicModel(() => {});
  next.activate(profile('one'));
  const fresh = createSession(reopened, undefined, next);
  await fresh.send({ requestId: randomUUID(), revision: reopened.revision, user: 'after restart' });
  await t.waitFor(() => assert.equal(fresh.activeRunId, undefined));
  assert.deepEqual(requests.at(-1).messages.slice(1), [{ role: 'user', content: 'after restart' }]);
  assert.equal(queries.length, 11);
  next.revoke();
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

function noteCalls(...ids) {
  const tool_calls = ids.map((id, index) => ({ index, id, type: 'function', function: { name: 'read_note', arguments: '{}' } }));
  return 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }], usage }) + '\n\n' + done;
}

test('one ink policy per generation hands receipts to the next turn but not to the next generation', async t => {
  const { requests, profile } = await loopback(t, (res, i) => res.end(i === 1 ? noteCalls('ink-1') : frame('answer', 'stop') + done));
  const topic = createTopicModel(() => {}, [], () => ({ inkHandoff: 'session', inkBudgetKb: '8' }));
  topic.activate(profile('one'), undefined, undefined, [note.reader]);
  const { ink } = topic.bindRun();
  assert.equal(ink.capacity, 8192);
  assert(Object.isFrozen(ink));
  const root = await mkdtemp(join(tmpdir(), 'fold-topic-ink-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const history = await openHistory(join(root, 'topic'));
  const session = createSession(history, undefined, topic, 4000);
  t.after(() => session.close());
  async function ask(user) {
    await session.send({ requestId: randomUUID(), revision: history.revision, user });
    await t.waitFor(() => assert.equal(session.activeRunId, undefined));
    assert.equal(history.read().turns.at(-1).status, 'completed');
  }
  await ask('first');
  assert.equal(topic.bindRun().ink, ink);
  await ask('second');
  assert.match(requests[2].messages.at(-2).content, /TOOL_ONLY/);
  assert.doesNotMatch(JSON.stringify(history.read()), /TOOL_ONLY/);
  topic.reconfigure();
  assert.notEqual(topic.bindRun().ink, ink);
  await ask('third');
  assert.doesNotMatch(JSON.stringify(requests[3]), /TOOL_ONLY/);
});

test('eager factory folds ordered call IDs by UTF-8 bytes and switches back to on-demand', async t => {
  const { requests, profile } = await loopback(t, (res, i) => {
    if (i === 1 || i === 4) res.end(noteCalls('one', 'two'));
    else if (i === 2 || i === 5) res.end(noteCalls('last'));
    else res.end(frame('final', 'stop', usage) + done);
  });
  const pack = { id: 'notes', version: '1', manual: 'Notes', loaded: false,
    readers: [{ ...note.reader, read: () => '墨'.repeat(100) }] };
  const policy = { abilityLoading: 'eager', safeFold: 'auto', foldThreshold: '50' };
  const topic = createTopicModel(() => {}, p => { assert.equal(p, policy); return [pack]; }, () => policy);
  topic.activate(profile('one'));
  assert.equal(await topic.execute(input('fold')), 'final');
  assert.deepEqual(requests[0].tools.map(x => x.function.name), ['read_note', 'vability']);
  const rows = requests[2].messages;
  assert.deepEqual(rows.filter(x => x.role === 'tool').map(x => x.tool_call_id), ['last']);
  assert.equal(rows[2].content, '[已折叠只读工具批次 · read_note#one(300B), read_note#two(300B)]');
  assert.equal(topic.state().usage.reads, 3);
  policy.foldThreshold = '70';
  topic.reconfigure();
  assert.equal(await topic.execute(input('retain')), 'final');
  assert.deepEqual(requests[5].messages.filter(x => x.role === 'tool').map(x => x.tool_call_id), ['one', 'two', 'last']);
  policy.abilityLoading = 'on-demand';
  topic.reconfigure();
  assert.equal(await topic.execute(input('manual')), 'final');
  assert.deepEqual(requests[6].tools.map(x => x.function.name), ['vability']);
  assert.equal(pack.loaded, false);
});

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

test('optional memory yields to tool space, mandatory data of the same size blocks dispatch', async t => {
  const { requests, profile } = await loopback(t, res => res.end(frame('ok', 'stop') + done));
  const topic = createTopicModel(() => {});
  const data = 'x'.repeat(3500);
  topic.activate(profile('one'));
  topic.setSource(topic.identity, 'tools', note);
  topic.setSource(topic.identity, 'memory', { recall: () => data });
  const turn = input('original');
  assert.equal(await topic.execute(turn), 'ok');
  assert.equal(requests[0].messages.at(-1).content, 'original');
  topic.activate(profile('two'), { snapshot: () => ({ tail: data }) });
  topic.setSource(topic.identity, 'tools', note);
  await assert.rejects(topic.execute(turn), /CONTEXT_LIMIT/);
  assert.equal(turn.history.turns[0].user, 'original');
  assert.equal(requests.length, 1);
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
