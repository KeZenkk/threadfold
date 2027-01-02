// Timers now re-check the absolute deadline. Advance the injected clock with each tick.
let mockNow = 0;
import test from 'node:test';
import assert from 'node:assert/strict';
import { stagePort } from '../flow/stage.mjs';
const plan = { action: 'continue', next: 'run', delay: 2 };
for (const settled of [false, true])
  test('reject after binding; settled=' + settled, async () => {
    const timers = [];
    let old;
    const port = stagePort({
      now: () => mockNow,
      schedule(fn, ms) {
        const invoke = fn;
        fn = () => {
          mockNow += ms;
          return invoke();
        };
        if (ms === 2000) timers.push(fn);
      },
      clear() {},
      async wake(k, n, s, start) {
        old = start('second');
        if (settled) {
          await old.execute('y', plan);
          port.settle(k, { id: 'second', phase: 'completed' });
        }
        throw Error('rejected');
      },
    });
    await port.enable('k', 'first').execute('a', plan);
    port.settle('k', { id: 'first', phase: 'completed' });
    await timers[0]();
    assert.equal(port.inspect('k').state, settled ? 'scheduled' : 'paused');
    assert.equal(port.enable('k', 'retry'), null);
    await assert.rejects(old.execute('x', plan));
    port.close();
  });
