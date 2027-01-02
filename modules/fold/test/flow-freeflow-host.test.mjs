import test from 'node:test';
import a from 'node:assert/strict';
import { desktopFlow } from '../flow/desktop-flow.mjs';
import { installPilotFinish } from '../native/finish.mjs';
import { setup } from '../test/desktop-retry-fixture.mjs';
const topic = { ownerType: 'agent', ownerId: 'A1', topicId: 'topic_river' };
const call = (action, id) => ({
  role: 'assistant',
  content: '',
  tool_calls: [
    {
      id,
      type: 'function',
      function: {
        name: 'fc',
        arguments: JSON.stringify({
          tool: 'flow_plan',
          action,
          ...(action === 'start' ? { next: 'check-600s', delay: 600 } : {}),
        }),
      },
    },
  ],
});
test('desktop FC -> finish -> chat -> wake -> complete; no hint in rows', { timeout: 20000 }, async (t) => {
  let now = 0;
  const timers = new Set(),
    done = [];
  const d = desktopFlow({
    now: () => now,
    schedule(fn, ms) {
      const ticket = { fn, due: now + ms };
      timers.add(ticket);
      return ticket;
    },
    clear: (ticket) => timers.delete(ticket),
  });
  const wire = [];
  const f = await setup(t, 0, {
    flowForTopic: d.flowForTopic,
    wire: (b) => wire.push(b),
    answer: (n) =>
      n === 1
        ? call('start', 'arm1')
        : n === 4
          ? call('complete', 'end4')
          : { role: 'assistant', content: 'reply ' + n },
  });
  const { host } = f.window();
  d.attach(host);
  t.after(() => d.close());
  await installPilotFinish({
    host,
    dataRoot: f.root,
    agentConfigManager: {},
    viewing: () => topic,
    send() {},
    flowForTopic: d.flowForTopic,
    observe: (e) => {
      if (e.type === 'finished') done.push(e.phase);
    },
    recorder: {
      list: async () => [],
      begin() {
        return { chunk() {}, finish() {} };
      },
    },
  });
  const state = () => d.control(topic, 'inspect');
  d.control(topic, 'auto');
  await f.send('work');
  await t.waitFor(() => a.equal(done.length, 1));
  a.equal(state().wakeAt, 600000);
  a.match(JSON.stringify(wire[1]), /本次运行状态/);
  const stale = [...timers][0];
  now = 180000;
  const chat = await f.send('hello');
  await t.waitFor(() => a.equal(done.length, 2));
  a.equal(state().wakeAt, 600000);
  a.equal(timers.size, 1);
  a.doesNotMatch(JSON.stringify(chat), /本次运行状态/);
  now = 610000;
  d.refresh();
  await stale.fn();
  a.equal(wire.length, 3);
  const next = [...timers][0];
  timers.delete(next);
  await next.fn();
  await t.waitFor(() => a.equal(done.length, 3));
  a.deepEqual(done, ['completed', 'completed', 'completed']);
  a.equal(wire.length, 5);
  a.match(JSON.stringify(wire[3]), /定时唤醒/);
  a.equal(state().state, 'auto');
  a.equal(timers.size, 0);
  const rows = await host.inspectRows({ itemId: topic.ownerId, topicId: topic.topicId });
  a.doesNotMatch(JSON.stringify(rows), /本次运行状态|自动续接/);
  a.match(JSON.stringify(rows), /reply 5/);
});
