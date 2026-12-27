import test from 'node:test';
import assert from 'node:assert/strict';
import { stepSpring, createClock } from '../desktop/vchat/spring.mjs';

for (const zeta of [0.5, 1]) {
  const params = { omega: 10, zeta };

  test(`spring zeta=${zeta} follows its damping response and snaps to rest`, () => {
    const s = { x: 0, v: 0 };
    let overshot = false;
    for (let i = 0; i < 600; i++) {
      const previous = s.x;
      const moving = stepSpring(s, 1, params, 1 / 60);
      if (zeta === 1) assert.ok(previous <= s.x && s.x <= 1);
      if (s.x > 1) overshot = true;
      if (moving === false) {
        assert.ok(i > 0);
        assert.equal(overshot, zeta < 1);
        assert.equal(s.x, 1);
        assert.equal(s.v, 0);
        assert.equal(stepSpring(s, 1, params, 1 / 60), false);
        return;
      }
      assert.equal(moving, true);
    }
    assert.fail('spring did not settle');
  });

  test(`spring zeta=${zeta} reaches comparable position and velocity at 60 and 120 Hz`, () => {
    function after200ms(hz) {
      const s = { x: 0, v: 0 };
      for (let i = 0; i < hz / 5; i++) {
        assert.equal(stepSpring(s, 1, params, 1 / hz), true);
      }
      return s;
    }
    const a = after200ms(60);
    const b = after200ms(120);
    assert.ok(Math.abs(a.x - b.x) < 0.01);
    assert.ok(Math.abs(a.v - b.v) < 0.1);
  });
}

test('rapid retargeting preserves momentum and settles at the latest target', () => {
  const s = { x: 0, v: 0 };
  const step = target => stepSpring(s, target, { omega: 10, zeta: 0.5 }, 1 / 120);
  for (let i = 0; i < 12; i++) step(1);
  const before = s.x;
  assert.ok(before > 0 && s.v > 0);
  assert.equal(step(-1), true);
  assert.ok(s.x > before && s.v > 0);
  for (let i = 0; i < 12; i++) step(-1);
  assert.ok(s.v < 0);
  assert.equal(step(0), true);
  for (let i = 0; i < 1200; i++) {
    if (step(0) === false) {
      assert.equal(s.x, 0);
      assert.equal(s.v, 0);
      return;
    }
  }
  assert.fail('spring did not settle after reversal');
});

function fakeHost() {
  const pending = new Map();
  let id = 0;
  return {
    requestAnimationFrame(callback) {
      pending.set(++id, callback);
      return id;
    },
    cancelAnimationFrame(handle) { pending.delete(handle); },
    get pending() { return pending.size; },
    frame(time) {
      // Requests made by callbacks belong to the next frame.
      for (const [handle, callback] of [...pending]) {
        if (pending.delete(handle)) callback(time);
      }
    }
  };
}

test('clock shares one frame, deduplicates ticks and stops without a trailing frame', () => {
  const host = fakeHost();
  const clock = createClock(host);
  const times = [];
  const longer = dt => times.push(dt) < 2;
  let calls = 0;
  const once = () => { calls++; return false; };
  clock.wake(longer);
  clock.wake(once);
  clock.wake(longer);
  assert.equal(host.pending, 1);
  host.frame(100);
  assert.equal(times.length, 1);
  assert.equal(calls, 1);
  assert.equal(host.pending, 1);
  clock.wake(longer);
  assert.equal(host.pending, 1);
  host.frame(116);
  assert.equal(times.length, 2);
  assert.ok(Math.abs(times[1] - 0.016) < 1e-9);
  assert.equal(calls, 1);
  assert.equal(host.pending, 0);

  clock.wake(once);
  assert.equal(host.pending, 1);
  host.frame(150);
  assert.equal(calls, 2);
  assert.equal(host.pending, 0);
});

test('clear cancels pending work and wake starts again without stale ticks', () => {
  const host = fakeHost();
  const clock = createClock(host);
  let a = 0, b = 0;
  const first = () => ++a < 2;
  clock.wake(first);
  clock.wake(() => { b++; return true; });
  host.frame(100);
  assert.equal(host.pending, 1);
  clock.clear();
  assert.equal(host.pending, 0);
  host.frame(116);
  assert.equal(a, 1);
  assert.equal(b, 1);

  clock.wake(first);
  assert.equal(host.pending, 1);
  host.frame(132);
  assert.equal(a, 2);
  assert.equal(b, 1);
  assert.equal(host.pending, 0);
});
