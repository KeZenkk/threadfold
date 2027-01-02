// Timers now re-check the absolute deadline. Advance the injected clock with each tick.
let mockNow = 0;
import test from 'node:test';
import assert from 'node:assert/strict';
import { stagePort } from '../flow/stage.mjs';
const plan = { action: 'continue', next: 'run', delay: 2 };
async function setup(wake) {
  const timers = [];
  const port = stagePort({
    wake,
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
  });
  await port.enable('k', 'first').execute('a', plan);
  port.settle('k', { id: 'first', phase: 'completed' });
  return { port, timers };
}
test('two wakes with early settlement and duplicate timer', async () => {
  let n = 0;
  const tools = [];
  const { port, timers } = await setup(async (k, next, sig, start) => {
    const id = 'r' + ++n,
      tool = start(id);
    tools.push(tool);
    await tool.execute(id, n === 1 ? plan : { action: 'wait' });
    port.settle(k, { id, phase: 'completed' });
    return id;
  });
  await Promise.all([timers[0](), timers[0]()]);
  assert.equal(n, 1);
  assert.equal(timers.length, 2);
  await timers[1]();
  assert.equal(n, 2);
  assert.notEqual(tools[0], tools[1]);
  assert.equal(timers.length, 2);
  await assert.rejects(tools[0].execute('late', plan));
  assert.equal(port.inspect('k').state, 'waiting');
  assert.ok(port.join('k', 'new'));
  port.close();
});
test('interruption while awaiting admission fences stale start', async () => {
  let late, release;
  const { port, timers } = await setup((k, n, s, start) => {
    late = start;
    return new Promise((r) => (release = r));
  });
  const p = timers[0]();
  port.cancel('k');
  const fresh = port.enable('k', 'fresh');
  assert.equal(late('old'), null);
  release('old');
  await p;
  await fresh.execute('x', plan);
  port.settle('k', { id: 'fresh', phase: 'completed' });
  assert.equal(timers.length, 2);
  port.close();
});
