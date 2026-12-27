// stepSpring: bilalgursen/liquid-glass (MIT, see SOURCES.md), TypeScript types removed.
// https://github.com/bilalgursen/liquid-glass/blob/2107a389cc0afecacc98e94c3ebb935123eea4d9/src/components/liquid-glass/engine.ts
/** Damped spring. `omega` = speed (rad/s), `zeta` = damping ratio (< 1 bounces). Returns true while moving. */
export function stepSpring(s, target, { omega, zeta, eps }, dt) {
  const d = s.x - target;
  if (zeta > 0.9995) {
    const b = s.v + omega * d;
    const e = Math.exp(-omega * dt);
    s.x = target + (d + b * dt) * e;
    s.v = (s.v - omega * b * dt) * e;
  } else {
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const b = (s.v + zeta * omega * d) / wd;
    const e = Math.exp(-zeta * omega * dt);
    const cos = Math.cos(wd * dt);
    const sin = Math.sin(wd * dt);
    const x = (d * cos + b * sin) * e;
    s.x = target + x;
    s.v = e * wd * (b * cos - d * sin) - zeta * omega * x;
  }
  // Thresholds scale with the target so pixel springs do not idle on an invisible tail.
  const scale = Math.max(1, Math.abs(target));
  const threshold = eps ?? 5e-4 * scale;
  const settled = Math.abs(s.x - target) < threshold && Math.abs(s.v) < threshold * 10;
  if (settled) {
    s.x = target;
    s.v = 0;
  }
  return !settled;
}

export function createClock(host) {
  const ticks = new Set();
  let frameId = null;
  let last = null;

  function frame(now) {
    // The first frame after idle establishes the rAF time origin.
    const dt = last === null ? 0 : (now - last) / 1000;
    last = now;
    for (const tick of ticks) {
      const moving = tick(dt);
      if (last === null) return; // clear() ended this run, even if the tick woke a new one.
      if (!moving) ticks.delete(tick);
    }
    if (ticks.size) {
      frameId = host.requestAnimationFrame(frame);
    } else {
      frameId = last = null;
    }
  }

  return {
    wake(tick) {
      ticks.add(tick);
      if (frameId === null) frameId = host.requestAnimationFrame(frame);
    },
    clear() {
      if (frameId !== null) host.cancelAnimationFrame(frameId);
      ticks.clear();
      frameId = last = null;
    },
  };
}
