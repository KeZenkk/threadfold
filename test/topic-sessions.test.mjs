import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRegistry } from '../runtime/registry.mjs';
import { openHistory } from '../runtime/history.mjs';
import { topicSessions } from '../runtime/topic-sessions.mjs';

test('select shares one open, validates ownership even on cache hits and drains before exit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fold-pool-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const r = await openRegistry(root);
  const a = await r.createAgent('A'), b = await r.createAgent('B');
  const x = await r.createTopic(a.id, 'chat'), y = await r.createTopic(b.id, 'chat');
  const topics = new Map();
  let opens = 0;
  const pool = topicSessions(root, r, topics, () => {}, path => { opens++; return openHistory(path); });
  const { select } = pool.directory;
  assert.deepEqual(await Promise.all([select(a.id, x.id), select(a.id, x.id)]), [x, x]);
  assert.equal((await select(b.id, x.id)).error, 'FORBIDDEN');
  assert.equal(opens, 1);
  const before = topics.get(x.scope).snapshot();
  const late = select(b.id, y.id);
  const drained = pool.close();
  assert.equal((await late).error, 'CLOSED');
  assert.deepEqual(await drained, [true, true]);
  assert.notEqual(topics.get(x.scope), topics.get(y.scope));
  const next = new Map();
  const reopened = topicSessions(root, await openRegistry(root), next, () => {});
  await reopened.directory.select(a.id, x.id);
  assert.deepEqual(next.get(x.scope).snapshot(), before);
  await reopened.close();
});

test('cancel close preserves unsaved turn and restores topic access', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fold-return-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const r = await openRegistry(root);
  const a = await r.createAgent('A');
  const x = await r.createTopic(a.id, 'first'), y = await r.createTopic(a.id, 'other');
  const topics = new Map();
  let fail = true;
  const unexpected = [];
  const pool = topicSessions(root, r, topics, () => {}, async path => {
    const h = await openHistory(path);
    return new Proxy(h, { get(target, key) {
      if (key === 'finish') return async (...args) => {
        if (fail) throw Error('disk full');
        try { return await target.finish(...args); }
        catch (error) { unexpected.push(error); throw error; }
      };
      return target[key];
    } });
  });
  const { select } = pool.directory;
  await select(a.id, x.id);
  const s = topics.get(x.scope);
  const input = () => ({ requestId: crypto.randomUUID(), user: 'hello', revision: s.snapshot().revision });
  const { runId } = await s.send(input());
  assert.deepEqual(await pool.close(), [false]);
  assert.equal((await select(a.id, y.id)).error, 'CLOSED');
  pool.resume();
  assert.deepEqual(await select(a.id, y.id), y);
  assert.equal((await s.send(input())).error, 'UNSAVED');
  fail = false;
  assert.equal(await s.retry(runId), true);
  assert.equal(s.snapshot().turns.length, 1);
  fail = true;
  const second = await s.send(input());
  assert.ok(second.runId);
  assert.deepEqual(await pool.close(), [false, true]);
  pool.resume();
  fail = false;
  assert.equal(await s.retry(second.runId), true);
  assert.equal(s.snapshot().turns.length, 2);
  assert.ok((await s.send(input())).runId);
  const saved = await pool.close();
  assert.deepEqual(unexpected, []);
  assert.deepEqual(saved, [true, true]);
});
