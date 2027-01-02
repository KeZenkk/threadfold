import test from 'node:test';
import a from 'node:assert/strict';
import { desktopFlow } from '../flow/desktop-flow.mjs';
const topic = { ownerType: 'agent', ownerId: 'sam', topicId: 'task' };
function rig(t, auto = false) {
  let now = 1000,
    interrupt,
    timer = 0,
    turns = 0;
  const events = new Map();
  const d = desktopFlow({
    now: () => now,
    clear: (id) => events.delete(id),
    schedule(fn, ms) {
      a.ok(ms >= 0 && ms <= 2147483647);
      events.set(++timer, { due: now + ms, fn });
      return timer;
    },
  });
  const p = d.flowForTopic(topic),
    control = (x) => d.control(topic, x);
  d.attach({
    watchFlow(_, fn) {
      interrupt = fn;
      return () => {
        interrupt = null;
      };
    },
    async deliver(body, signal, bind) {
      bind('w' + ++turns);
      return { success: true };
    },
  });
  t.after(() => d.close());
  control(auto ? 'auto' : 'arm');
  p.admitted('first');
  async function advance(ms) {
    now += ms;
    for (const [id, e] of [...events])
      if (e.due <= now) {
        events.delete(id);
        await e.fn();
      }
  }
  const act = (id, action = 'continue', delay = 600) =>
    p.packForRun(id).readers[0].read({ action, next: 'verify', delay }, null, 'x');
  const end = (id, error) => p.settle(id, error ? 'failed' : 'completed', error);
  return {
    p,
    control,
    advance,
    act,
    end,
    sleep(ms) {
      now += ms;
      d.refresh();
    },
    turns: () => turns,
    info: () => control('inspect'),
    interrupt: () => interrupt(),
    events,
    async begin(delay) {
      await act('first', 'start', delay);
      end('first');
    },
  };
}
for (const auto of [false, true])
  test('600s + chat, original deadline and no duplicate, auto=' + auto, async (t) => {
    const r = rig(t, auto);
    await r.begin();
    await r.advance(123000);
    const release = r.interrupt();
    a.ok(r.p.admitted('talk'));
    release();
    r.end('talk');
    a.equal(r.info().wakeAt, 601000);
    await r.advance(476999);
    a.equal(r.turns(), 0);
    await r.advance(1);
    a.equal(r.turns(), 1);
    await r.advance(1000);
    a.equal(r.turns(), 1);
  });
test('overdue waits for chat to settle, stale callback fenced', async (t) => {
  const r = rig(t);
  await r.begin();
  const stale = [...r.events.values()][0].fn;
  const release = r.interrupt();
  r.p.admitted('talk');
  release();
  await stale();
  await r.advance(601000);
  a.equal(r.turns(), 0);
  r.end('talk');
  await r.advance(0);
  a.equal(r.turns(), 1);
  r.control('stop');
  await stale();
  a.equal(r.turns(), 1);
});
test('pause after turn, chat cannot resume, explicit resume fires once', async (t) => {
  const r = rig(t);
  await r.act('first', 'start');
  r.control('pause');
  a.equal(r.info().state, 'pausing');
  r.end('first');
  await r.advance(1800000);
  const release = r.interrupt();
  r.p.admitted('chat');
  release();
  r.end('chat');
  a.equal(r.info().state, 'paused');
  r.control('resume');
  r.control('resume');
  await r.advance(0);
  a.equal(r.turns(), 1);
});
for (const seconds of [1800, 86400, 3000000])
  test('long clock ' + seconds, async (t) => {
    const r = rig(t);
    await r.begin(seconds);
    await r.advance(seconds * 1000 - 1);
    a.equal(r.turns(), 0);
    await r.advance(1);
    a.equal(r.turns(), 1);
  });
test('wait survives, complete is terminal', async (t) => {
  const r = rig(t);
  await r.act('first', 'wait');
  r.end('first');
  a.equal(r.info().state, 'waiting');
  a.equal(r.events.size, 0);
  r.p.admitted('reply');
  await r.act('reply', 'complete');
  r.end('reply');
  a.equal(r.info().state, 'off');
});
test('fifth infrastructure failure pauses; success resets', async (t) => {
  const r = rig(t);
  await r.begin(2);
  for (let i = 1; i <= 10; i++) {
    await r.advance(90000);
    a.equal(r.turns(), i);
    if (i === 5) await r.act('w5', 'continue', 2);
    r.end('w' + i, i === 5 ? undefined : 'TIMEOUT');
    a.equal(r.info().errors, i % 5 || (i === 5 ? 0 : 5));
  }
  a.equal(r.info().state, 'paused');
  await r.advance(99000);
  a.equal(r.turns(), 10);
});
test('automatic capability is not an activity', (t) => {
  const r = rig(t, true);
  a.equal(r.info().state, 'ready');
  r.end('first');
  a.equal(r.info().state, 'auto');
  a.equal(r.events.size, 0);
});
test('wall clock resume and pause fence old callbacks', async (t) => {
  const r = rig(t);
  await r.begin();
  const old = [...r.events.values()][0];
  r.control('pause');
  r.sleep(3600000);
  await old.fn();
  a.equal(r.turns(), 0);
  r.control('resume');
  r.sleep(1);
  await r.advance(0);
  a.equal(r.turns(), 1);
  a.equal(r.events.size, 0);
});
test('two submissions hold the same wake until both release', async (t) => {
  const r = rig(t);
  await r.begin(2);
  const a1 = r.interrupt(),
    a2 = r.interrupt();
  a1();
  a1();
  await r.advance(3000);
  a.equal(r.turns(), 0);
  a2();
  await r.advance(0);
  a.equal(r.turns(), 1);
});
test('user changes a scheduled task; old due callback is stale', async (t) => {
  const r = rig(t);
  await r.begin(600);
  const old = [...r.events.values()][0];
  const release = r.interrupt();
  r.p.admitted('chat');
  release();
  await r.act('chat', 'continue', 1800);
  r.end('chat');
  await r.advance(600000);
  await old.fn();
  a.equal(r.turns(), 0);
  await r.advance(1200000);
  a.equal(r.turns(), 1);
});
test('stop while held, later settlement cannot resurrect activity', async (t) => {
  const r = rig(t);
  await r.begin(2);
  const release = r.interrupt();
  r.p.admitted('chat');
  const pack = r.p.packForRun('chat');
  r.control('stop');
  release();
  r.end('chat');
  await a.rejects(pack.readers[0].read({ action: 'start', next: 'old' }, null, 't'));
  await r.advance(9999);
  a.equal(r.turns(), 0);
  a.equal(r.info().state, 'off');
});
