// Timers now re-check the absolute deadline. Advance the injected clock with each tick.
let mockNow = 0;
import test from 'node:test';
import assert from 'node:assert/strict';
import { stagePort } from '../flow/stage.mjs';
for (const mode of ['completed', 'failed', 'cancelled', 'interrupt', 'wait'])
  test(mode, async () => {
    const timers = [],
      calls = [];
    const port = stagePort({
      now: () => mockNow,
      schedule: (fn, ms) =>
        timers.push({
          fn: () => {
            mockNow += ms;
            return fn();
          },
          ms,
        }),
      clear: () => {},
      wake: (k, s) => calls.push(s),
    });
    const tool = port.enable('a', 'r');
    await tool.execute('c', { action: mode === 'wait' ? 'wait' : 'continue', next: 'test', delay: 3 });
    assert.equal(timers.length, 0);
    for (const id of ['other', 'r', 'r'])
      port.settle('a', {
        id,
        phase: mode === 'interrupt' ? 'completed' : mode === 'wait' ? 'completed' : mode,
      });
    if (mode === 'interrupt') port.cancel('a');
    for (const t of timers.filter((t) => t.ms === 3000)) await t.fn();
    assert.deepEqual(calls, mode === 'completed' ? ['test'] : []);
    await assert.rejects(tool.execute('stale', { action: 'wait' }));
    port.close();
    assert.equal(port.enable('b', 'r'), null);
  });
