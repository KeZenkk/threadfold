import { createFlow } from './flow.mjs';
const actions = ['start', 'continue', 'wait', 'complete'];
const parameters = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: actions },
    next: { type: 'string', maxLength: 512 },
    delay: { type: 'integer', minimum: 2 },
  },
};
export function stagePort(opts) {
  const pending = new Map(),
    activities = new Map();
  let closed = false;
  const flow = createFlow({
    ...opts,
    async wake(key, next, signal, bind) {
      let started;
      const onStart = (id) => {
        if (started || closed || signal.aborted || pending.has(key) || !bind(id)) return null;
        started = id;
        return begin(key, id, 'wake');
      };
      try {
        const id = await opts.wake(key, next, signal, onStart);
        if (!started && id) onStart(id);
      } catch (e) {
        if (started && pending.get(key)?.id === started) pending.delete(key);
        throw e;
      }
    },
  });
  function cancel(key) {
    activities.delete(key);
    pending.delete(key);
    flow.stop(key);
  }
  function begin(key, id, kind) {
    const token = { id, kind };
    pending.set(key, token);
    const valid = () => !closed && pending.get(key) === token && flow.active(key);
    const active = () => valid() && (kind !== 'first' || !!token.plan);
    return {
      name: 'flow_plan',
      label: '自在心流',
      parameters,
      description: 'Plan independent work. Delay in seconds.',
      active,
      valid,
      planned: () => !!token.plan,
      status: () =>
        active()
          ? { ...flow.inspect(key), kind, action: token.plan?.action, interrupted: token.interrupted }
          : null,
      progress(fingerprint) {
        if (valid()) {
          token.work = true;
          (token.batch ??= []).push(fingerprint);
        }
      },
      unsafe() {
        if (valid()) {
          token.unsafe = true;
          flow.pause(key, 'reconcile');
        }
      },
      success() {
        if (active()) {
          flow.success(key);
          token.failure = null;
        }
      },
      failure(code) {
        if (active()) token.failure ??= code;
      },
      retry() {
        return active() && kind === 'wake' ? flow.failedAttempt(key) : 0;
      },
      async execute(callId, p, signal) {
        if (signal?.aborted || !valid() || token.unsafe) throw Error('FLOW_INACTIVE');
        const starting = p?.action === 'start',
          action = starting ? 'continue' : p?.action;
        const secs = p?.delay ?? 5;
        if (
          !actions.includes(p?.action) ||
          !Number.isSafeInteger(secs) ||
          secs < 2 ||
          secs * 1000 > 8640000000000000 - (opts.now ?? Date.now)() ||
          (action === 'continue' && (typeof p.next !== 'string' || !p.next.trim() || p.next.length > 512))
        )
          throw Error('INVALID_PLAN');
        if (token.kind === 'chat' && flow.paused(key) && action !== 'complete') throw Error('FLOW_PAUSED');
        if (token.plan?.action === 'complete') throw Error('FLOW_INACTIVE');
        if (starting || activities.has(key)) activities.set(key, { idle: 0 });
        token.plan = { action, next: p.next, delay: secs * 1000 };
        return {
          content: [{ type: 'text', text: 'Pending successful settlement' }],
          details: { action: p.action },
        };
      },
    };
  }
  function settle(key, { id, phase, failure }) {
    const t = pending.get(key);
    if (!t || t.id !== id) return;
    pending.delete(key);
    const activity = activities.get(key);
    if (!t.plan && t.kind !== 'chat' && activity && phase === 'completed') {
      const signature = t.batch?.join(':');
      activity.idle = (t.work && signature !== activity.previous) || t.interrupted ? 0 : activity.idle + 1;
      activity.previous = signature;
      t.plan =
        activity.idle < 2
          ? {
              action: 'continue',
              next: '依据已有进度继续，避免重复操作。完成用 complete，需要用户用 wait。',
              delay: 2000,
            }
          : { action: 'wait' };
    }
    flow.settle(key, id, { ...t.plan, status: phase, failure: t.failure ?? failure, unsafe: t.unsafe });
    if (!flow.active(key)) activities.delete(key);
  }
  return {
    refresh: flow.refresh,
    pause: flow.pause,
    resume: flow.resume,
    paused: flow.paused,
    inspect(key) {
      const t = pending.get(key);
      const state = flow.inspect(key);
      return t?.kind === 'first' && !t.plan && !state?.paused ? { ...state, state: 'ready' } : state;
    },
    active: flow.active,
    enable(key, id) {
      if (closed || flow.active(key)) return null;
      activities.delete(key);
      return flow.start(key, id) ? begin(key, id, 'first') : null;
    },
    hold(key) {
      const token = pending.get(key);
      if (token) token.interrupted = true;
      return flow.hold(key);
    },
    join(key, id) {
      if (closed || pending.has(key) || !flow.join(key, id)) return null;
      return begin(key, id, 'chat');
    },
    cancel,
    settle,
    close() {
      closed = true;
      pending.clear();
      activities.clear();
      flow.close();
    },
  };
}
