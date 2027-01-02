import { desktopFlow } from '../flow/desktop-flow.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('provider and finish share a topic controller; stale finish cannot disable replacement', () => {
  const f = desktopFlow(),
    t = { ownerType: 'agent', ownerId: 'a', topicId: 'default' },
    p = f.flowForTopic(t);
  assert.throws(() => f.control(t, 'arm'));
  f.attach({ deliver() {}, watchFlow() {} });
  assert.throws(() => f.control(t, 'submit'));
  assert.equal(f.control(t, 'arm'), 'armed');
  assert.ok(p.admitted('first'));
  assert.ok(p.packForRun('first'));
  f.control(t, 'stop');
  f.control(t, 'arm');
  assert.ok(p.admitted('second'));
  f.flowForTopic(t).settle('first', 'failed');
  assert.ok(p.packForRun('second'));
  f.close();
  assert.equal(p.packForRun('second'), undefined);
  assert.throws(() => f.control(t, 'arm'));
});

test('desktop flow rejects untyped and group topics', () => {
  const f = desktopFlow();
  f.attach({ deliver() {}, watchFlow() {} });
  for (const ownerType of [undefined, 'group']) {
    const t = { ownerType, ownerId: 'a', topicId: 'default' };
    assert.equal(f.flowForTopic(t), undefined);
    assert.throws(() => f.control(t, 'arm'), /INVALID_TOPIC/);
  }
  f.close();
});
