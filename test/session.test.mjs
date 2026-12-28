import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openHistory } from '../runtime/history.mjs';
import { createSession } from '../runtime/session.mjs';
import { project } from '../runtime/context.mjs';
import { createResponder } from '../runtime/agent.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { createInk } from '../runtime/ink.mjs';

test('ink deletion and generation changes fence late derived receipts even with reused call IDs', () => {
  const controller = new AbortController();
  const policy = { capacity: 4096, mark_history: () => true, resend: () => true, adjacentUser: true };
  const store = createInk(policy, controller.signal);
  const other = createInk(policy, controller.signal);
  const begin = id => store.begin(id, controller.signal);
  const a = begin('a');
  a.stage('k', 'peek', 'first');
  assert.deepEqual(a.rows('a'), []);
  a.settle(true);
  a.stage('late', 'peek', 'stale-summary');
  const b = begin('b');
  b.stage('k', 'peek', 'second');
  b.settle(false);
  assert.deepEqual(b.rows('b'), []);
  assert.equal(b.rows('a').length, 1);
  assert.deepEqual(other.begin('b', controller.signal).rows('a'), []);
  const c = begin('c');
  c.stage('k', 'peek', 'pending');
  store.clear();
  c.settle(true);
  c.stage('late', 'peek', 'deleted-summary');
  assert.deepEqual(c.rows('a'), []);
  assert.deepEqual(c.rows('c'), []);
  controller.abort();
});

const input = (revision = 0) => ({ requestId: randomUUID(), user: '你好', revision });
async function fixture(t, execute, io = fs, deadline = 5000) {
  const root = await fs.mkdtemp(join(tmpdir(), 'fold-'));
  const dir = join(root, 'topic');
  const history = await openHistory(dir, io);
  const events = [];
  const session = createSession(history, e => events.push(e), execute, deadline);
  t.after(async () => { await session.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const idle = () => t.waitFor(() => assert.equal(session.snapshot().live, null), { timeout: 4000, interval: 5 });
  return { ...session, idle, dir, file: join(dir, 'history.json'), history, events };
}

test('real Faux streams, final saved once, next projection contains one prompt', async t => {
  const s = await fixture(t);
  const first = input();
  await s.send(first);
  await s.idle();
  const events = s.events;
  assert.ok(events.some(e => e.type === 'text'));
  assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
  assert.equal(events.at(-1).type, 'settled');
  const doc = s.snapshot();
  assert.equal(doc.turns[0].assistant, '离线回声 · 你好');
  const second = input(2);
  second.user = 'next';
  const ack = await s.send(second);
  const context = project(s.snapshot(), ack.runId);
  assert.deepEqual(context.messages.map(m => m.role), ['system', 'user', 'assistant']);
  assert.equal(context.prompt.content, 'next');
  await s.idle();
  assert.equal(s.snapshot().turns[1].assistant, '离线回声 · next');
});

test('admission reads no history snapshot; only the executor gets an isolated copy', async t => {
  const gate = Promise.withResolvers();
  const s = await fixture(t, ({ history }) => {
    history.turns[0].user = 'not persisted';
    return gate.promise;
  });
  const read = t.mock.method(s.history, 'read');
  const req = input();
  const ack = await s.send(req);
  assert.equal((await s.send(input(1))).error, 'BUSY');
  assert.equal(read.mock.callCount(), 1);
  gate.resolve('saved');
  await s.idle();
  read.mock.resetCalls();
  const replay = await s.send(req);
  assert.deepEqual(replay, { runId: ack.runId, status: 'completed', revision: 2 });
  replay.status = 'failed';
  assert.equal((await s.send(req)).status, 'completed');
  assert.equal((await s.send({ ...req, user: 'changed' })).error, 'CONFLICT');
  assert.equal((await s.send(input())).error, 'STALE');
  assert.equal(read.mock.callCount(), 0);
});

test('reservation, duplicate ACK across restart, conflict, stale and BUSY', async t => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const s = await fixture(t, () => { calls++; return gate.promise; });
  const req = input();
  const first = s.send(req);
  const duplicate = s.send(req);
  assert.equal((await s.send(input())).error, 'BUSY');
  assert.equal((await s.send({ ...req, user: 'different' })).error, 'CONFLICT');
  assert.deepEqual(await first, await duplicate);
  assert.equal(calls, 1);
  gate.resolve('one');
  await s.idle();
  await s.close();
  const next = createSession(await openHistory(s.dir), undefined, () => calls++);
  assert.equal((await next.send(req)).status, 'completed');
  assert.equal((await next.send(input())).error, 'STALE');
  assert.equal(calls, 1);
  assert.equal(next.snapshot().turns.length, 1);
});

test('stop fences late frames, cancelled group never becomes context, old stop is harmless', async t => {
  const gate = Promise.withResolvers();
  let late;
  const s = await fixture(t, ({ delta }) => { late = delta; delta('preview'); return gate.promise; });
  const a = await s.send(input());
  assert.equal(s.snapshot().live.text, 'preview');
  assert.ok(s.stop(a.runId));
  await s.idle();
  late('stale');
  assert.equal(s.snapshot().turns[0].status, 'cancelled');
  assert.equal(s.snapshot().turns[0].assistant, undefined);
  assert.equal(Object.hasOwn(s.snapshot().turns[0], 'partial'), false);
  const b = await s.send(input(2));
  assert.equal(s.stop(a.runId), false);
  assert.equal(project(s.snapshot(), b.runId).messages.length, 1);
  gate.resolve('ok');
  await s.idle();
  assert.deepEqual(s.snapshot().turns.map(t => t.status), ['cancelled', 'completed']);
});

test('close during begin prevents dispatch; deadline isolates an unresponsive provider', async t => {
  let calls = 0;
  const s = await fixture(t, () => { calls++; });
  const ack = s.send(input());
  await s.close();
  await ack;
  assert.equal(calls, 0);
  assert.equal(s.snapshot().turns[0].status, 'cancelled');
  const hung = await fixture(t, () => new Promise(() => {}), fs, 10);
  await hung.send(input());
  await hung.idle();
  assert.equal(hung.snapshot().turns[0].status, 'failed');
  assert.equal(hung.snapshot().turns[0].failure, 'TIMEOUT');
});

test('failure hints are bounded session-only codes, not exception strings or model input', async t => {
  const s = await fixture(t, ({ history }) => {
    if (history.turns.length === 1) throw Error('CONTEXT_LIMIT');
    if (history.turns.length === 2) throw Error('HTTP_401 private-secret');
    if (history.turns.length === 3) throw Error('HTTP_429');
    return JSON.stringify(history).includes('failure') ? 'leak' : 'ok';
  });
  for (let i = 0; i < 4; i++) { await s.send(input(i * 2)); await s.idle(); }
  assert.deepEqual(s.snapshot().turns.map(t => t.failure), ['CONTEXT_LIMIT', undefined, 'HTTP_429', undefined]);
  assert.equal(s.snapshot().turns.at(-1).assistant, 'ok');
  assert.deepEqual(s.snapshot(8), { revision: 8, live: null });
  assert.doesNotMatch(JSON.stringify(s.snapshot()), /private-secret/);
  assert.doesNotMatch(await fs.readFile(s.file, 'utf8'), /failure|private-secret|CONTEXT_LIMIT|HTTP_/);
});

test('provider length: reopen the visible partial, never replay the failed group or its hint', async t => {
  const profile = createModelProfile({ baseUrl: 'https://fixture.invalid/v1', modelId: 'fixture',
    contextWindow: 65536 }, 'fixture-only');
  const partial = '未完成'.repeat(4096);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    requests.push(JSON.parse(init.body));
    const first = requests.length === 1;
    const packet = { choices: [{ index: 0, delta: { content: first ? partial : '答' }, finish_reason: first ? 'length' : 'stop' }] };
    return new Response(`data: ${JSON.stringify(packet)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const s = await fixture(t, createResponder(profile));
  const request = input();
  const { runId } = await s.send(request);
  await s.idle();
  const failed = { requestId: request.requestId, runId, user: request.user, status: 'failed', partial };
  assert.deepEqual(s.snapshot().turns, [{ ...failed, failure: 'OUTPUT_LIMIT' }]);
  await s.close();
  const reopened = createSession(await openHistory(s.dir), undefined, createResponder(profile));
  t.after(() => reopened.close());
  assert.deepEqual(reopened.snapshot().turns, [failed]);
  assert.doesNotMatch(await fs.readFile(s.file, 'utf8'), /failure|OUTPUT_LIMIT/);
  await reopened.send({ ...input(2), user: '继续' });
  await t.waitFor(() => assert.equal(reopened.snapshot().live, null));
  assert.equal(reopened.snapshot().turns[1].assistant, '答');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].messages, [requests[0].messages[0], { role: 'user', content: '继续' }]);
  assert.doesNotMatch(JSON.stringify(requests[1]), /你好|未完成|OUTPUT_LIMIT/);
});

test('failed begin does not dispatch; failed finish freezes, retry persists without rerun', async t => {
  let calls = 0, fail = true;
  let lateDraft;
  const s = await fixture(t, ({ delta }) => { calls++; lateDraft = delta; fail = true; return 'saved'; }, {
    ...fs, async rename(...args) {
      if (fail) throw Object.assign(new Error(), { code: 'ENOSPC' });
      await fs.rename(...args);
    },
  });
  const req = input();
  assert.equal((await s.send(req)).error, 'FULL');
  assert.equal(calls, 0);
  fail = false;
  const ack = await s.send(req);
  await t.waitFor(() => assert.equal(s.snapshot().live?.phase, 'unsaved'));
  assert.equal(s.snapshot().live.text, 'saved');
  assert.equal((await s.send(input())).error, 'UNSAVED');
  lateDraft('', 'replace');
  assert.equal(s.snapshot().live.text, 'saved');
  assert.deepEqual(await s.remove(ack.runId, 1), { error: 'UNSAVED' });
  fail = false;
  assert.ok(await s.retry(ack.runId));
  assert.equal(calls, 1);
  assert.equal(s.snapshot().revision, 2);
});

test('remove returns only the original prompt, drops the receipt and persists monotonic revisions', async t => {
  const s = await fixture(t, () => 'answer');
  const images = [{ name: '图.png', mimeType: 'image/png', data: 'YWJj' }];
  const req = { ...input(), user: '', images };
  const first = await s.send(req);
  await s.idle();
  const second = await s.send(input(2));
  await s.idle();
  const kept = s.snapshot().turns[1];
  const count = s.events.length;
  assert.deepEqual(await s.remove(first.runId, 4), { ok: true, revision: 5, user: '', images });
  assert.deepEqual(s.events.slice(count), [{ type: 'removed', runId: first.runId, seq: 0 }]);
  assert.deepEqual(s.snapshot(4).turns, [kept]);
  assert.deepEqual(s.snapshot(5), { revision: 5, live: null });
  assert.equal(s.history.receipt(req.requestId, '', images), undefined);
  assert.deepEqual((await openHistory(s.dir)).read(), { version: 1, revision: 5, turns: [kept] });
  assert.deepEqual(await s.remove(first.runId, 5), { error: 'STALE' });
  assert.deepEqual(await s.remove(second.runId, 4), { error: 'STALE' });
  assert.equal(s.events.length, count + 1);
  assert.deepEqual(await s.remove(second.runId, 5), { ok: true, revision: 6, user: '你好' });
  const reopened = await openHistory(s.dir);
  assert.deepEqual(reopened.read(), { version: 1, revision: 6, turns: [] });
  await reopened.begin(input(6), randomUUID());
  const recovered = (await openHistory(s.dir)).read();
  assert.equal(recovered.revision, 8);
  assert.equal(recovered.turns[0].status, 'interrupted');
});

test('remove rejects invalid, pending, busy and closed requests without mutating history', async t => {
  const s = await fixture(t, () => new Promise(() => {}));
  const { runId } = await s.send(input());
  for (const revision of [-1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(await s.remove(runId, revision), { error: 'INVALID' });
  }
  assert.deepEqual(await s.remove('bad', 1), { error: 'INVALID' });
  assert.deepEqual(await s.remove(runId, 0), { error: 'BUSY' });
  await assert.rejects(s.history.remove('bad', 1), /INVALID/);
  await assert.rejects(s.history.remove(runId, 1), /CONFLICT/);
  assert.equal(s.history.revision, 1);
  await s.close();
  assert.deepEqual(await s.remove(runId, 2), { error: 'CLOSED' });
  await assert.rejects(s.history.remove(runId, 1), /CONFLICT/);
  assert.equal(s.snapshot().turns[0].status, 'cancelled');
});

test('failed remove preserves disk, failure hint and revision; notification failure cannot undo a commit', async t => {
  let fault;
  const s = await fixture(t, () => { throw Error('HTTP_429'); }, { ...fs, async rename(...args) {
    if (fault) throw Object.assign(Error('private'), { code: fault });
    return fs.rename(...args);
  } });
  const { runId } = await s.send(input());
  await s.idle();
  const before = await fs.readFile(s.file, 'utf8');
  const count = s.events.length;
  for (const [code, error] of [['ENOSPC', 'FULL'], ['EACCES', 'STORAGE']]) {
    fault = code;
    assert.deepEqual(await s.remove(runId, 2), { error });
    assert.equal(s.events.length, count);
    assert.equal(s.snapshot().turns[0].failure, 'HTTP_429');
    assert.equal(s.history.revision, 2);
    assert.equal(await fs.readFile(s.file, 'utf8'), before);
    assert.deepEqual(await fs.readdir(s.dir), ['history.json']);
  }
  fault = null;
  await s.close();
  const next = createSession(s.history, () => { throw Error('disposed'); });
  assert.deepEqual(await next.remove(runId, 2), { ok: true, revision: 3, user: '你好' });
  assert.deepEqual((await openHistory(s.dir)).read().turns, []);
});

test('history rejects undersized or unsafe revisions and never writes an overflow', async t => {
  const s = await fixture(t, () => 'answer');
  const { runId } = await s.send(input());
  await s.idle();
  const doc = s.history.read();
  for (const revision of [1, 2.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
    await fs.writeFile(s.file, JSON.stringify({ ...doc, revision }));
    await assert.rejects(openHistory(s.dir), /INVALID_HISTORY/);
  }
  const raw = JSON.stringify({ ...doc, revision: Number.MAX_SAFE_INTEGER });
  await fs.writeFile(s.file, raw);
  const history = await openHistory(s.dir);
  await assert.rejects(history.remove(runId, history.revision), /INVALID_HISTORY/);
  assert.equal(await fs.readFile(s.file, 'utf8'), raw);
});

test('orphan is interrupted; edited or removed history cannot be silently overwritten', async t => {
  const s = await fixture(t);
  await s.history.begin(input(), randomUUID());
  const reopened = await openHistory(s.dir);
  assert.equal(reopened.read().turns[0].status, 'interrupted');
  await fs.writeFile(s.file, '{}');
  await assert.rejects(reopened.begin(input(2), randomUUID()), /HISTORY_CHANGED/);
  assert.equal(await fs.readFile(s.file, 'utf8'), '{}');
  await assert.rejects(openHistory(s.dir), /INVALID_HISTORY/);
  await fs.unlink(s.file);
  await assert.rejects(reopened.begin(input(2), randomUUID()), /ENOENT/);
  await assert.rejects(openHistory(s.dir), /ENOENT/);
});

test('rename with lost acknowledgement and stop during commit still produce one result', async t => {
  const gate = Promise.withResolvers();
  let renames = 0;
  const s = await fixture(t, () => 'answer', { ...fs, async rename(...args) {
    if (++renames === 2) await gate.promise;
    await fs.rename(...args);
    throw new Error('lost ack');
  } });
  const ack = await s.send(input());
  try {
    await t.waitFor(() => assert.equal(renames, 2));
    assert.equal(s.stop(ack.runId), false);
  } finally { gate.resolve(); }
  await s.idle();
  assert.equal(s.snapshot().turns[0].assistant, 'answer');
  assert.equal(renames, 2);
});

for (const stage of ['before-text', 'after-text']) {
  test(`A05: late ${stage} continuation cannot affect a new run`, async t => {
    const gate = Promise.withResolvers();
    const next = Promise.withResolvers();
    const reached = Promise.withResolvers();
    let calls = 0;
    const s = await fixture(t, async ({ delta }) => {
      if (++calls === 2) { delta('new'); return next.promise; }
      if (stage === 'after-text') delta('partial');
      reached.resolve();
      await gate.promise; // Simulate a dependency that ignores AbortSignal.
      delta('late');
      return 'obsolete';
    });
    const old = await s.send(input());
    await reached.promise;
    assert.equal(s.stop(old.runId), true);
    await s.idle();
    const fresh = await s.send(input(s.snapshot().revision));
    assert.equal(s.stop(old.runId), false);
    const before = s.snapshot();
    assert.equal(before.live.runId, fresh.runId);
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(s.snapshot(), before);
    next.resolve('new');
    await s.idle();
    assert.equal(calls, 2);
    assert.deepEqual(s.events.filter(e => e.type === 'settled').map(e => e.runId), [old.runId, fresh.runId]);
    const saved = (await openHistory(s.dir)).read();
    assert.deepEqual(saved.turns.map(x => x.status), ['cancelled', 'completed']);
    assert.equal(saved.turns[1].assistant, 'new');
  });
}

test('history v1 reopens >2 MiB and appends a long 513th pair without losing data', async t => {
  const { file, dir } = await fixture(t);
  const turns = Array.from({ length: 512 }, () => ({
    requestId: randomUUID(), runId: randomUUID(), user: '历史', assistant: '甲'.repeat(1500), status: 'completed',
  }));
  await fs.writeFile(file, JSON.stringify({ version: 1, revision: 1024, turns }));
  assert.ok((await fs.stat(file)).size > 2 ** 21);
  const history = await openHistory(dir);
  const request = { ...input(1024), user: '长问题🦋'.repeat(4096) };
  const runId = randomUUID(), answer = '长回复🐳'.repeat(4096);
  await history.begin(request, runId);
  await history.finish(runId, 1025, 'completed', answer);
  const reopened = await openHistory(dir);
  const doc = reopened.read();
  assert.equal(doc.turns.length, 513);
  assert.deepEqual(doc.turns.slice(0, 512), turns);
  assert.equal(doc.turns.at(-1).user, request.user);
  assert.equal(doc.turns.at(-1).assistant, answer);
  assert.deepEqual(reopened.receipt(request.requestId, request.user), { runId, revision: 1026, status: 'completed' });
});

test('snapshot never exposes a committed pending turn as idle before begin settles', async t => {
  const paused = Promise.withResolvers(), release = Promise.withResolvers();
  let armed = false;
  const io = {
    ...fs,
    async rename(from, to) {
      await fs.rename(from, to);
      if (armed) throw Object.assign(new Error('post-rename'), { code: 'EPERM' });
    },
    async rm(target, opts) {
      if (armed) {
        armed = false;
        paused.resolve();
        await release.promise;
      }
      return fs.rm(target, opts);
    },
  };
  const revoked = new AbortController();
  const s = await fixture(t, { bindRun: () => ({ execute: () => assert.fail('revoked'), revoked: revoked.signal }) }, io);
  armed = true;
  const ack = s.send(input(0));
  revoked.abort();
  await paused.promise;
  const snap = s.snapshot();
  assert.equal(snap.turns.at(-1)?.status, 'pending');
  assert.equal(snap.live?.phase, 'saving');
  release.resolve();
  await ack;
  await s.idle();
  assert.equal(s.snapshot().turns.at(-1)?.status, 'cancelled');
});
