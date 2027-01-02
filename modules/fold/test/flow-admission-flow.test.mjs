import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desktopFlow } from '../flow/desktop-flow.mjs';
test('only fresh direct user sends consume arm, failed sends release it', async () => {
  const f = desktopFlow(),
    t = { ownerType: 'agent', ownerId: 'a', topicId: 'default' };
  f.attach({ deliver() {}, watchFlow() {} });
  const p = f.flowForTopic(t);
  f.control(t, 'arm');
  const a = { message: { role: 'user' }, item: { requestId: 'intent' }, runId: 'r' };
  for (const x of [
    { replayed: true },
    { delivery: {} },
    { item: { requestId: 'r', delivery: {} } },
    { message: { role: 'assistant' } },
  ])
    assert.equal(p.beforeSend({ ...a, ...x }), false);
  assert.equal(f.control(t, 'state'), 'armed');
  assert.ok(p.beforeSend(a));
  assert.equal(p.packForRun('intent'), undefined);
  assert.ok(p.packForRun('r'));
  p.settle('r', 'failed');
  assert.equal(f.control(t, 'state'), 'off');
  f.close();
});
