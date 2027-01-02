// Timers now re-check the absolute deadline. Advance the injected clock with each tick.
let mockNow = 0;
import test from 'node:test';
import a from 'node:assert/strict';
import { stagePort } from '../flow/stage.mjs';
import { adaptive } from '../runtime/adaptive.mjs';
import { toRows } from '../native/project-view.mjs';
function rig(t) {
  const timers = [],
    tools = [];
  const p = stagePort({
    now: () => mockNow,
    schedule(fn, ms) {
      const invoke = fn;
      fn = () => {
        mockNow += ms;
        return invoke();
      };
      if (ms < 900000) timers.push(fn);
    },
    clear() {},
    wake(k, next, s, bind) {
      tools.push(bind(String(tools.length + 1)));
    },
  });
  t.after(() => p.close());
  const tool = p.enable('t', '0');
  return {
    p,
    tool,
    tools,
    tick: () => timers.shift()(),
    settle: (n, phase = 'completed') => p.settle('t', { id: String(n), phase }),
    start: () => tool.execute('x', { action: 'start', next: 'check' }),
  };
}
test('activation alone never schedules', (t) => {
  const r = rig(t);
  r.settle(0);
  a.equal(r.p.active('t'), false);
});
test('100 distinct tool batches across automatic wakes', async (t) => {
  const r = rig(t);
  await r.start();
  r.settle(0);
  for (let i = 1; i <= 100; i++) {
    await r.tick();
    adaptive(r.tools.at(-1)).batch({ calls: [{ name: 'project_forge' }], results: [{ content: String(i) }] });
    r.settle(i);
  }
  a.equal(r.tools.length, 100);
  a.equal(r.p.inspect('t').state, 'scheduled');
});
test('two idle wakes wait without more dispatches', async (t) => {
  const r = rig(t);
  await r.start();
  r.settle(0);
  await r.tick();
  r.settle(1);
  await r.tick();
  r.settle(2);
  a.equal(r.p.inspect('t').state, 'waiting');
});
for (const cancel of [true, false])
  test('deferred wake cancel=' + cancel, async (t) => {
    const r = rig(t);
    await r.start();
    r.settle(0);
    r.p.pause('t');
    await r.tick();
    a.equal(r.tools.length, 0);
    r.p.resume('t');
    if (cancel) r.p.cancel('t');
    await r.tick();
    a.equal(r.tools.length, cancel ? 0 : 1);
  });
test('no stage injection', () => {
  const x = adaptive({});
  for (let i = 0; i < 15; i++) {
    x.batch({ calls: [] });
    a.equal(x.project('body'), 'body');
  }
});
test('projection keeps real messages and answers', () => {
  const identity = () => ({
    id: 'flow_12345678-1234-1234-1234-123456789012',
    name: 'Flow',
    delivery: { source: { role: 'assistant', _metadata: { createdBy: 'flow' } } },
  });
  for (const background of [true, false]) {
    const rows = toRows(
      [{ background, user: '自动续接', assistant: 'found', runId: 'abc', status: 'completed' }],
      identity,
    );
    a.equal(rows.length, background ? 1 : 2);
    a.equal(rows.at(-1).content, 'found');
  }
});
