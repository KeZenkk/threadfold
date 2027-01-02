// Timers now re-check the absolute deadline. Advance the injected clock with each tick.
let mockNow = 0;
import test from 'node:test';
import a from 'node:assert/strict';
import {
  loopback,
  input,
  toolReply,
  toolCall,
  frame,
  done,
  lastToolReceipt,
  toolNames,
} from '../test/fixtures/topic-loop.mjs';
import { createResponder } from '../runtime/agent.mjs';
import { stagePort } from '../flow/stage.mjs';
import { flowPack } from '../flow/flow-pack.mjs';
test('model calls flow_plan then settles', async (t) => {
  const ticks = [];
  const port = stagePort({
    now: () => mockNow,
    schedule(f, ms) {
      if (ms === 2000) ticks.push(f);
    },
    clear() {},
    wake() {},
  });
  t.after(() => port.close());
  const p = await loopback(t, (res, n) =>
    res.end(
      (n === 1
        ? toolReply(toolCall(0, 'call_plan', 'flow_plan', { action: 'continue', next: 'verify', delay: 2 }))
        : frame('ok', 'stop')) + done,
    ),
  );
  const x = input('start');
  const pack = flowPack(port.enable('topic', x.runId));
  const respond = createResponder(p.profile('test'), undefined, undefined, [pack]);
  await respond(x);
  a.ok(toolNames(p.requests[0]).includes('flow_plan'));
  a.equal(lastToolReceipt(p.requests[1]).tool_call_id, 'call_plan');
  a.equal(ticks.length, 0);
  port.settle('topic', { id: x.runId, phase: 'completed' });
  a.equal(ticks.length, 1);
});
import { queueFlow } from '../flow/queue-flow.mjs';
test('reused responder exposes plan only for armed run', async (t) => {
  const q = queueFlow({ router: {}, topic: { ownerId: 'a', topicId: 'b' } });
  t.after(() => q.close());
  const p = await loopback(t, (res) => res.end(frame('ok', 'stop') + done));
  const respond = createResponder(p.profile('test'), {
    snapshot: async () => ({}),
    openFlow: (id) => q.packForRun(id),
  });
  const x = input('armed');
  a.ok(q.start(x.runId));
  a.equal(q.packForRun('wrong'), undefined);
  await respond(x);
  q.cancel();
  await respond(input('plain'));
  a.deepEqual(
    p.requests.map((r) => toolNames({ ...r, tools: r.tools ?? [] }).includes('flow_plan')),
    [true, false],
  );
});
