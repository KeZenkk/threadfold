// Timers now re-check the absolute deadline. Advance the injected clock with each tick.
let mockNow = 0;
import test from 'node:test';
import a from 'node:assert/strict';
import { deployment as setup, deploymentTopic as topic } from '../test/fixtures/topic-loop.mjs';
import { queueFlow } from '../flow/queue-flow.mjs';
for (const cancel of [false, true])
  test('real delivery cancel=' + cancel, { timeout: 10000 }, async (t) => {
    const p = await setup(t),
      router = await p.create();
    let tick, received;
    const f = queueFlow({
      router,
      topic,
      onTool: (...args) => (received = args),
      now: () => mockNow,
      schedule: (fn, ms) => {
        const invoke = fn;
        fn = () => {
          mockNow += ms;
          return invoke();
        };
        if (ms === 2000) tick = fn;
      },
      clear: () => {},
    });
    t.after(() => f.close());
    await f.start('first').execute('fc', { action: 'continue', delay: 2, next: 'step-2' });
    f.settle('first', 'completed');
    a.equal(typeof tick, 'function');
    if (cancel) f.cancel();
    await tick();
    await tick();
    if (!cancel) {
      a.ok(received?.[0]);
      await t.waitFor(() => a.equal(p.requests.length, 1));
      const m = JSON.parse(p.requests[0].body.messages.at(-1).content);
      a.equal(m.invitation, 'step-2');
      a.equal(m.role, 'assistant');
      await t.waitFor(() => a.equal(router.active, false));
    }
    a.equal(p.requests.length, cancel ? 0 : 1);
  });
test('cancel after delivery starts but before admission', { timeout: 10000 }, async (t) => {
  const p = await setup(t),
    router = await p.create();
  let tick, pending;
  const f = queueFlow({
    router: {
      deliver(...args) {
        pending = router.deliver(...args);
        return pending;
      },
    },
    topic,
    onTool: () => a.fail(),
    now: () => mockNow,
    schedule(fn, ms) {
      const invoke = fn;
      fn = () => {
        mockNow += ms;
        return invoke();
      };
      if (ms === 2000) tick = fn;
    },
    clear() {},
  });
  t.after(() => f.close());
  await f.start('first').execute('fc', { action: 'continue', delay: 2, next: 'step-2' });
  f.settle('first', 'completed');
  const done = tick();
  a.ok(pending);
  f.cancel();
  await done;
  a.equal((await pending).success, false);
  a.equal(p.requests.length, 0);
});

test('cancel during intent commit reconciles before returning', { timeout: 10000 }, async (t) => {
  const fs = (await import('node:fs/promises')).default,
    { syncBuiltinESMExports } = await import('node:module');
  const p = await setup(t),
    router = await p.create();
  let tick, pending, file;
  const f = queueFlow({
    router: {
      deliver(...args) {
        pending = router.deliver(...args);
        return pending;
      },
    },
    topic,
    onTool: () => a.fail(),
    now: () => mockNow,
    schedule(fn, ms) {
      const invoke = fn;
      fn = () => {
        mockNow += ms;
        return invoke();
      };
      if (ms === 2000) tick = fn;
    },
    clear() {},
  });
  t.after(() => f.close());
  const rename = fs.rename;
  fs.rename = async function (from, to) {
    const result = await rename(from, to);
    if (!file && String(to).endsWith('.json')) {
      const d = JSON.parse(await fs.readFile(to, 'utf8'));
      if (d.staged && d.intents?.length) {
        file = to;
        f.cancel();
      }
    }
    return result;
  };
  syncBuiltinESMExports();
  try {
    await f.start('first').execute('fc', { action: 'continue', delay: 2, next: 'step-2' });
    f.settle('first', 'completed');
    await tick();
    a.ok(file);
    a.equal((await pending).success, false);
    a.equal(p.requests.length, 0);
    const doc = JSON.parse(await fs.readFile(file, 'utf8'));
    a.equal(doc.staged, undefined);
    a.equal(doc.intents.at(-1).notAdmitted, true);
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
  }
});
test('trusted user submit preempts scheduled wake before await', { timeout: 10000 }, async (t) => {
  const p = await setup(t),
    router = await p.create();
  let tick;
  const f = queueFlow({
    router,
    topic,
    onTool: () => a.fail('late binding'),
    now: () => mockNow,
    schedule: (fn, ms) => {
      const invoke = fn;
      fn = () => {
        mockNow += ms;
        return invoke();
      };
      if (ms === 2000) tick = fn;
    },
    clear: () => {},
  });
  t.after(() => f.close());
  await f.start('first').execute('fc', { action: 'continue', delay: 2, next: 'old-plan' });
  f.settle('first', 'completed');
  const sent = p.send('human-first');
  await tick();
  await sent;
  await t.waitFor(() => a.equal(router.active, false));
  a.equal(p.requests.length, 1);
  a.match(JSON.stringify(p.requests[0].body.messages), /human-first/);
});
