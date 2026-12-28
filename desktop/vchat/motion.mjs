import { createClock, stepSpring } from './spring.mjs';
import { mountPress } from './press.mjs';

const settle = { omega: 19, zeta: .74, eps: .12 };
const arrive = { omega: 26, zeta: 1 };

// Travel relative to the newly selected button. Its label and hit box never move.
function lens(clock) {
  const y = { x: 0, v: 0 };
  let target;
  function release() {
    if (!target) return;
    target.style.removeProperty('--slide');
    target.classList.remove('gliding');
    target = null;
  }
  function reset() {
    release();
    y.x = y.v = 0;
  }
  function paint() {
    const stretch = Math.min(.24, Math.abs(y.v) / 2600);
    target.style.setProperty('--slide', `translateY(${y.x}px) scale(${1 - stretch * .22},${1 + stretch})`);
  }
  function tick(dt) {
    if (!target) return false;
    if (!target.isConnected || !stepSpring(y, 0, settle, dt)) {
      reset();
      return false;
    }
    paint();
    return true;
  }
  function move(from, to) {
    if (from === to) return;
    if (!from?.isConnected) return reset();
    const delta = from.getBoundingClientRect().top - to.getBoundingClientRect().top;
    if (!delta) return reset();
    release();
    y.x += delta;
    target = to;
    target.classList.add('gliding');
    paint();
    clock.wake(tick);
  }
  return { move, reset };
}

export function mountMotion(signal) {
  const clock = createClock(window);
  const agents = lens(clock), topics = lens(clock);
  const reduce = matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)');
  let controls, tail;
  const progress = { x: 0, v: 0 };
  function finish() {
    if (!tail) return;
    tail.style.removeProperty('opacity');
    tail.style.removeProperty('translate');
    tail = null;
  }
  function enter(dt) {
    if (!tail) return false;
    if (!tail.isConnected || !stepSpring(progress, 1, arrive, dt)) {
      finish();
      return false;
    }
    tail.style.opacity = .5 + .5 * progress.x;
    tail.style.translate = `0 ${6 * (1 - progress.x)}px`;
    return true;
  }
  const light = document.querySelector('.water-light path');
  const surface = document.querySelector('.chat-messages-container');
  const log = document.getElementById('chatMessages');
  const status = document.getElementById('status');
  // Source pixels: stars, orbital bead and reflections; the PNGs have different crests.
  const highlights = [
    ['moonfold.svg', 1600, 1000, [[514,205], [735,132], [1284,196], [1250,292], [958,530], [948,559], [975,600], [930,638]]],
    ['mingyue-shallows-light.png', 1536, 1024, [[711,388], [873,439], [945,352], [1095,297], [623,466], [1275,616]]],
    ['mingyue-abyss-dark.png', 1536, 1024, [[757,405], [817,419], [924,356], [1097,268], [582,536], [1232,594]]],
  ];
  function clearGlint() {
    for (const animation of light.getAnimations()) animation.cancel();
  }
  function twinkle(event) {
    if ((event.target !== surface && event.target !== log) || status.dataset.phase !== 'idle' ||
        matchMedia('(prefers-reduced-transparency: reduce)').matches) return;
    const style = getComputedStyle(document.body);
    const art = highlights.find(([name]) => style.backgroundImage.includes(name));
    if (!art) return;
    // Match fixed background-size: cover including the sea themes' off-centre crops.
    const [, width, height, points] = art;
    const scale = Math.max(innerWidth / width, innerHeight / height);
    const left = (innerWidth - width * scale) * parseFloat(style.backgroundPositionX) / 100;
    const top = (innerHeight - height * scale) * parseFloat(style.backgroundPositionY) / 100;
    let nearest, distance = 22;
    for (const [u, v] of points) {
      const x = left + u * scale, y = top + v * scale;
      const delta = Math.hypot(event.clientX - x, event.clientY - y);
      if (delta >= distance) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit !== surface && hit !== log) continue;
      nearest = `translate(${x}px, ${y}px)`;
      distance = delta;
    }
    if (!nearest) return;
    clearGlint();
    light.animate([
      { transform: nearest + ' scale(.35)', opacity: 0 },
      { transform: nearest + ' scale(1.25)', opacity: 1, offset: .26 },
      { transform: nearest + ' scale(.55)', opacity: 0 },
    ], { duration: 620, easing: 'ease-out' });
  }
  function stop() {
    clearGlint();
    controls?.abort();
    controls = null;
    document.activeViewTransition?.skipTransition();
    clock.clear();
    agents.reset();
    topics.reset();
    finish();
  }
  function sync() {
    if (reduce.matches || document.hidden || !document.hasFocus()) return stop();
    if (controls) return;
    controls = new AbortController();
    mountPress(document, clock, controls.signal);
    surface.addEventListener('click', twinkle, { signal: controls.signal, passive: true });
    window.addEventListener('resize', clearGlint, { signal: controls.signal });
  }
  reduce.addEventListener('change', sync, { signal });
  document.addEventListener('visibilitychange', sync, { signal });
  window.addEventListener('blur', stop, { signal });
  window.addEventListener('focus', sync, { signal });
  signal.addEventListener('abort', stop, { once: true });
  sync();
  return {
    theme(apply) {
      if (!controls) return apply();
      // Swap the palette once, not once per frame on every message descendant.
      const swap = document.startViewTransition(() => { if (!signal.aborted) apply(); });
      // Retargeting or changing scope cancels the old picture, not its theme update.
      swap.ready.catch(error => {
        if (error.name !== 'AbortError') throw error;
      });
    },
    clearGlint,
    hideSidebar() { agents.reset(); topics.reset(); },
    agent(from, to) { if (controls) agents.move(from, to); },
    topic(from, to) {
      document.activeViewTransition?.skipTransition();
      if (controls) topics.move(from, to);
    },
    append(item) {
      if (!controls) return;
      finish();
      tail = item;
      progress.x = progress.v = 0;
      enter(0);
      clock.wake(enter);
    }
  };
}
