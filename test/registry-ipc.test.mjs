import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRegistry } from '../runtime/registry.mjs';
import { registryBridge } from '../runtime/registry-ipc.mjs';

test('registry IPC limits sender, fields, ownership and storage errors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fold-reg-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const registry = await openRegistry(root);
  const handlers = new Map();
  const frame = { url: 'file:///main.html' };
  const sender = { mainFrame: frame };
  const dispose = registryBridge({ handle: handlers.set.bind(handlers), removeHandler: handlers.delete.bind(handlers) }, sender, frame.url, registry);
  const call = (op, data, senderFrame = frame) => handlers.get('fold:registry')({ sender, senderFrame }, { v: 1, op, ...data });
  assert.equal((await call('listAgents', {}, { ...frame })).error, 'FORBIDDEN');
  for (const data of [{ v: 2 }, { path: '/' }, { name: 'a'.repeat(129) }]) {
    assert.equal((await call('createAgent', { name: 'X', ...data })).error, 'INVALID');
  }
  assert.deepEqual(await call('listAgents'), []);
  const { id: agentId } = await call('createAgent', { name: 'A' });
  const other = await call('createAgent', { name: 'B' });
  const topic = await call('createTopic', { agentId, name: 'T' });
  assert.deepEqual(await call('select', { agentId, id: topic.id }), topic);
  assert.equal((await call('select', { agentId: other.id, id: topic.id })).error, 'FORBIDDEN');
  assert.equal((await call('deleteTopic', { agentId: other.id, id: topic.id })).error, 'FORBIDDEN');
  assert.equal((await call('deleteTopic', { agentId, id: topic.id, extra: 1 })).error, 'INVALID');
  assert.equal((await call('deleteTopic', { agentId, id: topic.id })).deleted, true);
  assert.equal((await call('deleteAgent', { id: other.id })).deleted, true);
  assert.equal((await call('listTopics', { agentId: other.id })).error, 'FORBIDDEN');
  registry.listAgents = () => { throw Error(root); };
  assert.deepEqual(await call('listAgents'), { error: 'STORAGE' });
  dispose();
  assert.equal(handlers.size, 0);
});
