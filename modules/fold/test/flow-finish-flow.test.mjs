// Timers now re-check the absolute deadline. Advance the injected clock with each tick.
let mockNow = 0;
import test from 'node:test';
import a from 'node:assert/strict';
import { deployment, deploymentTopic as topic } from '../test/fixtures/topic-loop.mjs';
import { installPilotFinish } from '../native/finish.mjs';
import { queueFlow } from '../flow/queue-flow.mjs';
test('real finish schedules once after completed answer', { timeout: 10000 }, async (t) => {
  const p = await deployment(t),
    router = await p.create(),
    ticks = [],
    finished = [],
    started = [];
  const flow = queueFlow({
    router,
    topic,
    onTool() {},
    now: () => mockNow,
    schedule(fn, ms) {
      const invoke = fn;
      fn = () => {
        mockNow += ms;
        return invoke();
      };
      if (ms === 2000) ticks.push(fn);
    },
    clear() {},
  });
  t.after(() => flow.close());
  await installPilotFinish({
    host: router,
    dataRoot: p.root,
    agentConfigManager: {},
    viewing: () => topic,
    send() {},
    flowForTopic: (x) => (x.ownerId === topic.ownerId && x.topicId === topic.topicId ? flow : null),
    observe: (e) => {
      if (e.type === 'finished') finished.push(e);
    },
    recorder: {
      list: async () => [],
      begin({ requestId }) {
        started.push(requestId);
        if (started.length === 1)
          flow.start(requestId).execute('plan', { action: 'continue', delay: 2, next: 'verify-second' });
        return { chunk() {}, finish() {} };
      },
    },
  });
  await p.send('first');
  await t.waitFor(() => a.equal(finished.length, 1));
  a.equal(finished[0].phase, 'completed');
  a.equal(ticks.length, 1);
  await t.waitFor(() => a.equal(router.active, false));
  await ticks[0]();
  await t.waitFor(() => a.equal(finished.length, 2));
  a.equal(p.requests.length, 2);
  a.equal(ticks.length, 1);
  a.match(JSON.stringify(p.requests[1].body.messages), /verify-second/);
});
