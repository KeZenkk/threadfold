import { queueFlow } from './queue-flow.mjs';
export function topicFlows(router, clock = {}) {
  const slots = new Map(),
    automatic = new Set();
  let closed = false;
  function key(t) {
    if (![t?.ownerId, t?.topicId].every((x) => typeof x === 'string' && x.trim()))
      throw Error('INVALID_TOPIC');
    return JSON.stringify([t.ownerId, t.topicId]);
  }
  function release(k) {
    const s = slots.get(k);
    slots.delete(k);
    s?.port?.close();
  }
  function stop(t) {
    const k = key(t);
    automatic.delete(k);
    release(k);
  }
  function state(t) {
    const k = key(t),
      s = slots.get(k);
    if (s?.port?.paused()) return 'paused';
    if (s?.armed) return 'armed';
    if (s?.port?.active()) return automatic.has(k) ? 'auto-active' : 'active';
    if (s) release(k);
    return automatic.has(k) ? 'auto' : 'off';
  }
  return {
    state,
    stop,
    refresh() {
      for (const s of slots.values()) s.port?.refresh();
    },
    inspect(t) {
      const mode = state(t);
      return { mode, state: mode, ...slots.get(key(t))?.port?.inspect() };
    },
    pause: (t) => slots.get(key(t))?.port?.pause(),
    resume: (t) => slots.get(key(t))?.port?.resume(),
    auto(t) {
      if (closed) throw Error('CLOSED');
      const k = key(t);
      if (!automatic.has(k)) {
        release(k);
        automatic.add(k);
      }
    },
    arm(t) {
      if (closed) throw Error('CLOSED');
      if (state(t) !== 'off') return false;
      slots.set(key(t), { armed: true });
      return true;
    },
    admitted(t, id) {
      if (closed || !id) return false;
      const k = key(t),
        auto = automatic.has(k);
      state(t);
      let s = slots.get(k);
      if (!s && auto) {
        s = { armed: true };
        slots.set(k, s);
      }
      if (s?.port) return !!s.port.join(id);
      if (!s?.armed) return false;
      s.armed = false;
      try {
        s.port = queueFlow({ ...clock, router, topic: t, auto });
        if (s.port.start(id)) return true;
        release(k);
        return false;
      } catch (e) {
        release(k);
        throw e;
      }
    },
    joinQueued(t, id) {
      return !!slots.get(key(t))?.port?.join(id);
    },
    pack(t, id) {
      return slots.get(key(t))?.port?.packForRun(id);
    },
    settle(t, id, phase, failure) {
      slots.get(key(t))?.port?.settle(id, phase, failure);
      return state(t);
    },
    close() {
      closed = true;
      for (const k of slots.keys()) release(k);
      automatic.clear();
    },
  };
}
