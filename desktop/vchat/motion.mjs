import { createClock, stepSpring } from './spring.mjs';
import { mountPress } from './press.mjs';

const settle = { omega: 19, zeta: .74 };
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

// Each row follows a page from the spine to the outer edge. One path per row.
function seedPages(weave) {
  const rows = [];
  for (const side of [-1, 1]) {
    for (let i = 0; i <= 24; i++) {
      const path = document.createElementNS(weave.namespaceURI, 'path');
      const dots = [];
      const v = i / 24;
      const edge = i >= 23;
      const width = 116 + v * 16;
      const curl = side === 1 ? Math.max(0, 1 - i / 9) ** 2 : 0;
      if (curl || i < 4) path.classList.add('crest');
      else if (side === 1) path.classList.add('verso');
      for (let j = 0; j <= 30; j++) {
        const u = j / 30;
        // A raised leaf on the right peels away from the sheet beneath it.
        const x = side * (3 + u * (width - 41 * curl));
        const y = -27 + 101 * v - 24 * u - 15 * Math.sin(Math.PI * u)
          - 54 * curl * Math.sin(u * 1.7) + (edge ? 6 * (i - 22) : 0);
        dots.push({ x, y, dx: { x: 0, v: 0 }, dy: { x: 0, v: 0 } });
      }
      const rest = points(dots);
      path.setAttribute('d', rest);
      path.setAttribute('stroke-width', edge ? 1.55 : 2.35 - .55 * v);
      path.setAttribute('opacity', edge ? .5 : .9 - .48 * v);
      path.style.setProperty('--scatter', 'translate(' + side * (48 + 3 * i) + 'px,' + (i - 12) * 6 + 'px) rotate(' + side * (i - 12) * 2 + 'deg)');
      weave.append(path);
      rows.push({ path, dots, rest, displaced: false, duration: 920 + i * 12 });
    }
  }
  return rows;
}

function points(dots) {
  let result = '';
  for (const { x, y, dx, dy } of dots) {
    result += 'M' + (x + dx.x).toFixed(2) + ' ' + (y + dy.x).toFixed(2) + 'h0';
  }
  return result;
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
  const weave = document.querySelector('.thread-weave');
  const gathering = [];
  const surface = weave.parentElement;
  let pages, pointer, empty = false;
  function ripple(dt) {
    if (!empty) return false;
    const center = pointer && pointer.matrixTransform(weave.getScreenCTM().inverse());
    let moving = false;
    for (const row of pages) {
      if (!center && !row.displaced) continue;
      let displaced = false;
      for (const dot of row.dots) {
        const x = center ? dot.x - center.x : 0;
        const y = center ? dot.y - center.y : 0;
        const weight = center ? Math.max(0, 1 - (x * x + y * y) / 42 ** 2) ** 3 : 0;
        if (!weight && !dot.dx.x && !dot.dy.x && !dot.dx.v && !dot.dy.v) continue;
        const mx = stepSpring(dot.dx, (x - .38 * y) * weight, settle, dt);
        const my = stepSpring(dot.dy, (y + .38 * x) * weight, settle, dt);
        moving ||= mx || my;
        displaced ||= weight > 0 || mx || my;
      }
      if (displaced || row.displaced) row.path.setAttribute('d', displaced ? points(row.dots) : row.rest);
      row.displaced = displaced;
    }
    return moving;
  }
  function follow(event) {
    if (!empty || event.pointerType === 'touch') return;
    pointer = event.type === 'pointermove' ? new DOMPoint(event.clientX, event.clientY) : null;
    clock.wake(ripple);
  }
  function clearPages() {
    for (const animation of gathering) animation.cancel();
    gathering.length = 0;
    pointer = null;
    if (!empty) return;
    for (const row of pages) {
      if (!row.displaced) continue;
      for (const { dx, dy } of row.dots) dx.x = dx.v = dy.x = dy.v = 0;
      row.path.setAttribute('d', row.rest);
      row.displaced = false;
    }
  }
  function stop() {
    clearPages();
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
    for (const type of ['pointermove', 'pointerleave', 'pointercancel']) {
      surface.addEventListener(type, follow, { signal: controls.signal, passive: true });
    }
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
    leavePages(loading) {
      clearPages();
      empty = false;
      if (loading) weave.setAttribute('hidden', '');
    },
    gather() {
      clearPages();
      pages ??= seedPages(weave);
      empty = true;
      weave.removeAttribute('hidden');
      if (!controls) return;
      for (const { path, duration } of pages) {
        gathering.push(path.animate([
          { transform: 'var(--scatter)', opacity: 0 },
          { transform: 'none' },
        ], { duration, easing: 'cubic-bezier(.26,.05,.18,1.04)' }));
      }
    },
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
