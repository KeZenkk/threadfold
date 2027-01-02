import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topicFlows } from '../flow/topic-flow.mjs';
const a = { ownerId: 'a', topicId: 'default' },
  b = { ...a, ownerId: 'b' };
test('explicit one-shot opt-in per owner and topic', () => {
  const f = topicFlows({});
  try {
    assert.equal(f.admitted(a, 'x'), false);
    f.arm(a);
    assert.equal(f.admitted(b, 'x'), false);
    assert.ok(f.admitted(a, 'x'));
    assert.ok(f.pack(a, 'x'));
    assert.equal(f.pack(b, 'x'), undefined);
    assert.equal(f.arm(a), false);
    assert.equal(f.settle(a, 'x', 'completed'), 'off');
    assert.equal(f.admitted(a, 'y'), false);
  } finally {
    f.close();
  }
});
test('interrupt retains tool, close discards armed slots', () => {
  let interrupt;
  const f = topicFlows({
    watchFlow(t, fn) {
      interrupt = fn;
    },
  });
  f.arm(a);
  f.arm(b);
  f.admitted(a, 'x');
  const release = interrupt();
  assert.ok(f.pack(a, 'x'));
  assert.equal(f.state(a), 'active');
  release();
  assert.equal(f.state(b), 'armed');
  f.close();
  assert.equal(f.state(b), 'off');
  assert.throws(() => f.arm(a));
});
