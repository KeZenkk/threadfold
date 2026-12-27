import { stepSpring } from './spring.mjs';

// Tuning from bilalgursen/liquid-glass controls/glass/physics.ts (MIT).
const press = { omega: 16, zeta: .6 };
const hoverX = { omega: 17, zeta: .42 };
const hoverY = { omega: 12, zeta: .34 };
const pull = (delta, origin) => Math.max(-2.5, Math.min(2.5, origin + delta * .18));

export function mountPress(root, clock, signal) {
  if (signal.aborted) return;
  const card = root.querySelector('.chat-input-card');
  let ripple;
  card.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    const rect = card.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const reach = Math.max(x, rect.width - x);
    card.style.setProperty('--glint', `${x}px ${event.clientY - rect.top}px`);
    ripple?.cancel();
    ripple = card.animate([
      { transform: `scale(${rect.height / (reach + rect.height)},.44)`, opacity: 0, easing: 'ease-out' },
      { transform: 'scale(.42,.95)', opacity: .76, offset: .24, easing: 'cubic-bezier(.23,.62,.32,1)' },
      { transform: 'scale(1)', opacity: 0 },
    ], { pseudoElement: '::after', duration: 680 + 10 * Math.sqrt(reach) });
  }, { signal });
  signal.addEventListener('abort', () => {
    ripple?.cancel();
    card.style.removeProperty('--glint');
  }, { once: true });
  for (const button of root.querySelectorAll('#themeToggle, #toggleSidebarModeBtn, #toggleInspector, #hideInspector, #nextUiAccountSettingsBtn, #closePreferences, .chat-input-actions button')) {
    const { style } = button;
    const x = { x: 0, v: 0 }, y = { x: 0, v: 0 }, p = { x: 0, v: 0 };
    let hover = 0, down = null, dx = 0, dy = 0;
    const inactive = () => button.disabled || button.hidden;

    function reset() {
      down = null;
      hover = dx = dy = 0;
      for (const s of [x, y, p]) s.x = s.v = 0;
      for (const name of ['--gel-x', '--gel-y', '--gel-sx', '--gel-sy']) style.removeProperty(name);
    }

    function tick(dt) {
      if (signal.aborted || inactive()) return false;
      const mx = stepSpring(x, hover, hoverX, dt);
      const my = stepSpring(y, hover, hoverY, dt);
      const mp = stepSpring(p, down ? 1 : 0, press, dt);
      const moving = mx || my || mp;
      if (!moving && !hover && !down) {
        reset();
        return false;
      }
      if (!mp && !down) dx = dy = 0;
      const depth = p.x;
      style.setProperty('--gel-x', `${dx * depth}px`);
      style.setProperty('--gel-y', `${dy * depth}px`);
      style.setProperty('--gel-sx', 1 + .025 * x.x + (.03 * Math.abs(dx) - .05) * depth);
      style.setProperty('--gel-sy', 1 + .04 * y.x + (.045 * Math.abs(dy) - .09) * depth);
      return moving;
    }

    const on = (type, fn) => button.addEventListener(type, fn, { signal });
    on('pointerenter', e => {
      if (inactive() || !e.isPrimary || e.pointerType === 'touch') return;
      hover = 1;
      clock.wake(tick);
    });
    on('pointerdown', e => {
      if (inactive() || !e.isPrimary || e.button !== 0 || down) return;
      // Carry any unfinished pull into a re-press rather than teleporting to the centre.
      down = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, dx, dy };
      if (p.x === 0 && p.v === 0) p.v = 12; // A tap can end before the first frame.
      clock.wake(tick);
    });
    on('pointermove', e => {
      if (down?.pointerId !== e.pointerId) return;
      dx = pull(e.clientX - down.x, down.dx);
      dy = pull(e.clientY - down.y, down.dy);
      clock.wake(tick);
    });
    on('pointerup', e => {
      if (down?.pointerId !== e.pointerId) return;
      down = null;
      clock.wake(tick);
    });
    function leave(e) {
      if (!e.isPrimary || (down && down.pointerId !== e.pointerId) || (!hover && !down)) return;
      down = null;
      hover = 0;
      clock.wake(tick);
    }
    on('pointerleave', leave);
    on('pointercancel', leave);

    // The composer can swap or disable a button while the hover spring is asleep.
    const observer = new MutationObserver(() => { if (inactive()) reset(); });
    observer.observe(button, { attributeFilter: ['disabled', 'hidden'] });
    signal.addEventListener('abort', () => {
      observer.disconnect();
      reset();
    }, { once: true });
  }
}
