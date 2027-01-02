import { createFlow } from '../flow/flow.mjs';
import assert from 'node:assert/strict';
let q = [],
  n = 0,
  clock = 0;
const f = createFlow({
  now: () => clock,
  schedule: (cb, ms) =>
    q.push(() => {
      clock += ms;
      return cb();
    }),
  clear: () => {},
  wake: async () => ++n,
});
const go = { status: 'completed', action: 'continue', next: 'read result' };
for (const action of ['complete', 'done', 'failed', undefined]) {
  f.start('a', 1);
  f.settle('a', 1, { ...go, action });
  assert(!f.active('a'));
}
f.start('a', 1);
f.settle('a', 1, go);
const stale = q.at(-1);
f.stop('a');
f.start('a', 'first');
await stale();
assert.equal(n, 0);
for (let i = 0; i < 5; i++) {
  let t = i || 'first';
  f.settle('a', t, go);
  let count = q.length;
  f.settle('a', t, go);
  assert.equal(q.length, count);
  await q.at(-1)();
  assert.equal(n, i + 1);
}
f.settle('a', 5, go);
assert(f.active('a'));
f.stop('a');
console.log('PASS stop, stale timer, duplicate settle, no quota');
