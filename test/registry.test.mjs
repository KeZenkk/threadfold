import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRegistry } from '../modules/fold/runtime/registry.mjs';

async function sandbox(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'threadfold-reg-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test('same names stay separate; renames survive reopening without changing scope', async t => {
  const root = await sandbox(t);
  const r = await openRegistry(root);
  const a = await r.createAgent('A');
  const b = await r.createAgent('B');
  const x = await r.createTopic(a.id, 'chat');
  const y = await r.createTopic(b.id, 'chat');
  assert.ok(x.scope && y.scope);
  assert.notEqual(x.scope, y.scope);
  assert.deepEqual(r.select(b.id, x.id), { error: 'FORBIDDEN' });
  assert.deepEqual(await r.renameTopic(b.id, x.id, 'wrong'), { error: 'FORBIDDEN' });
  assert.deepEqual(await r.createTopic('../', 'bad'), { error: 'FORBIDDEN' });
  assert.deepEqual(await r.renameAgent(a.id, '  '), { error: 'INVALID' });
  r.listTopics(a.id)[0].name = 'mutated';
  assert.deepEqual(r.select(a.id, x.id), x);
  await r.renameAgent(a.id, 'new');
  const manual = r.renameTopic(a.id, x.id, 'renamed');
  const late = r.renameTopic(a.id, x.id, 'suggestion', x.name);
  await manual;
  assert.deepEqual(await late, { error: 'FORBIDDEN' });
  const reopened = await openRegistry(root);
  assert.deepEqual(reopened.listAgents(), [{ ...a, name: 'new' }, b]);
  assert.deepEqual(reopened.listTopics(a.id), [{ ...x, name: 'renamed' }]);
  assert.deepEqual(reopened.listTopics(b.id), [y]);

  assert.deepEqual(await reopened.deleteTopic('bad', x.id), { error: 'INVALID' });
  assert.deepEqual(await reopened.deleteTopic(b.id, x.id), { error: 'FORBIDDEN' });
  assert.deepEqual(await reopened.deleteTopic(a.id, x.id), {
    deleted: true,
    id: x.id,
    agentId: a.id,
    scope: x.scope,
  });
  assert.deepEqual(reopened.listTopics(a.id), []);
  assert.deepEqual(reopened.select(a.id, x.id), { error: 'FORBIDDEN' });

  assert.deepEqual(await reopened.deleteAgent('../bad'), { error: 'INVALID' });
  assert.deepEqual(await reopened.deleteAgent(b.id), {
    deleted: true,
    id: b.id,
    scopes: [y.scope],
    topicIds: [y.id],
  });
  assert.equal(reopened.hasAgent(b.id), false);
  assert.deepEqual(reopened.listTopics(b.id), { error: 'FORBIDDEN' });

  const afterDelete = await openRegistry(root);
  assert.deepEqual(afterDelete.listAgents(), [{ ...a, name: 'new' }]);
  assert.deepEqual(afterDelete.listTopics(a.id), []);
});

test('transient replacement retries the same file; permanent denial does not publish', async t => {
  const root = await sandbox(t);
  const attempts = [];
  let blocked = 2;
  const registry = await openRegistry(root, { ...fs, async rename(src, dest) {
    attempts.push(src);
    if (blocked-- > 0) throw Object.assign(new Error('locked'), { code: 'EPERM' });
    await fs.rename(src, dest);
  } });
  const saved = await registry.createAgent('saved');
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts).size, 1);
  blocked = Infinity;
  await assert.rejects(registry.renameAgent(saved.id, 'lost'), { code: 'EPERM' });
  assert.equal(attempts.length, 7);
  assert.deepEqual(registry.listAgents(), [saved]);
  assert.deepEqual((await openRegistry(root)).listAgents(), [saved]);
  assert.deepEqual(await fs.readdir(root), ['registry.json']);
});

test('concurrent creates on one handle persist in order', async t => {
  const root = await sandbox(t);
  const r = await openRegistry(root);
  const { id } = await r.createAgent('A');
  const rows = await Promise.all(Array.from({ length: 16 }, (_, i) => r.createTopic(id, String(i))));
  assert.equal(new Set(rows.map(row => row.id)).size, 16);
  assert.deepEqual((await openRegistry(root)).listTopics(id), rows);
});

test('failed rename leaves no partial state and does not poison subsequent writes', async t => {
  const root = await sandbox(t);
  let fail = false;
  const r = await openRegistry(root, { ...fs, async rename(...args) {
    if (fail) throw new Error('disk failure');
    return fs.rename(...args);
  } });
  const a = await r.createAgent('A');
  fail = true;
  await assert.rejects(r.renameAgent(a.id, 'lost'), /disk failure/);
  assert.deepEqual(r.listAgents(), [a]);
  assert.deepEqual(await fs.readdir(root), ['registry.json']);
  assert.deepEqual((await openRegistry(root)).listAgents(), [a]);
  fail = false;
  const b = await r.createAgent('B');
  assert.deepEqual((await openRegistry(root)).listAgents(), [a, b]);
});

test('corrupt and inconsistent registries are rejected without overwrite', async t => {
  const root = await sandbox(t);
  const file = join(root, 'registry.json');
  const r = await openRegistry(root);
  const a = await r.createAgent('A');
  const x = await r.createTopic(a.id, 'chat');
  for (const raw of ['{', JSON.stringify({ version: 1, agents: [a, a], topics: [] }),
    JSON.stringify({ version: 1, agents: [], topics: [x] }),
    JSON.stringify({ version: 1, agents: [a], topics: [{ ...x, scope: 'wrong' }] })]) {
    await fs.writeFile(file, raw);
    await assert.rejects(openRegistry(root), /JSON|INVALID_REGISTRY/);
    assert.equal(await fs.readFile(file, 'utf8'), raw);
  }
});
