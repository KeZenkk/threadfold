const MAX_TIMER = 2147483647;
const transient = new Set(['NETWORK', 'TIMEOUT', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'GATEWAY_ERROR']);
export function createFlow({ wake, schedule = setTimeout, clear = clearTimeout, now = Date.now }) {
  const jobs = new Map();
  function invalidate(j) {
    j.version++;
    if (j.timer !== undefined) clear(j.timer);
    j.timer = undefined;
    // Only abort unadmitted deliveries. A running tool is not a timer.
    j.admitting?.abort();
    j.admitting = null;
  }
  function stop(key) {
    const j = jobs.get(key);
    if (!j) return;
    jobs.delete(key);
    invalidate(j);
  }
  function start(key, turn) {
    if (!key || !turn || jobs.has(key)) return false;
    jobs.set(key, { key, turn, version: 0, holds: 0, paused: false, errors: 0, count: 0, waiting: false });
    return true;
  }
  function inspect(key) {
    const j = jobs.get(key);
    if (!j) return null;
    const state = j.paused
      ? j.turn && !j.chat
        ? 'pausing'
        : 'paused'
      : j.chat || j.holds
        ? 'yielding'
        : j.waiting
          ? 'waiting'
          : j.turn
            ? 'running'
            : 'scheduled';
    return {
      state,
      wakeAt: j.due ?? null,
      errors: j.errors,
      count: j.count,
      reason: j.reason ?? null,
      waiting: j.waiting,
      paused: j.paused,
    };
  }
  function pause(key, reason = 'user') {
    const j = jobs.get(key);
    if (!j) return;
    j.paused = true;
    j.reason = reason;
    invalidate(j);
  }
  function resume(key) {
    const j = jobs.get(key);
    if (!j?.paused) return;
    j.paused = false;
    j.reason = null;
    j.errors = 0;
    arm(j);
  }
  function hold(key) {
    const j = jobs.get(key);
    if (!j) return;
    j.holds++;
    invalidate(j);
    let released = false;
    return () => {
      if (released || jobs.get(key) !== j) return;
      released = true;
      j.holds--;
      arm(j);
    };
  }
  function join(key, id) {
    const j = jobs.get(key);
    if (!j || !id || j.turn) return false;
    invalidate(j);
    j.turn = id;
    j.chat = true;
    return true;
  }
  function arm(j, minimum = 0) {
    if (
      j.turn ||
      j.paused ||
      j.waiting ||
      j.holds ||
      j.due == null ||
      j.timer !== undefined ||
      j.admitting ||
      jobs.get(j.key) !== j
    )
      return;
    const generation = ++j.version;
    const ms = Math.min(MAX_TIMER, Math.max(minimum, j.due - now()));
    j.timer = schedule(async () => {
      if (j.version !== generation || jobs.get(j.key) !== j) return;
      j.timer = undefined;
      j.version++;
      if (now() < j.due) return arm(j);
      const ctrl = (j.admitting = new AbortController());
      let bound;
      function bind(id) {
        if (
          !id ||
          bound ||
          id === j.last ||
          ctrl.signal.aborted ||
          jobs.get(j.key) !== j ||
          j.admitting !== ctrl
        )
          return false;
        bound = id;
        j.admitting = null;
        j.turn = id;
        j.count++;
        j.busy = 0;
        j.due = null;
        return true;
      }
      try {
        const task =
          j.errors > 0
            ? '网络异常后恢复：先核对已执行的操作和回执，不重复写入。原目标：' + j.next.slice(0, 440)
            : j.next;
        const id = await wake(j.key, task, ctrl.signal, bind);
        if (!bound && !bind(id)) throw Error('FLOW_NOT_BOUND');
      } catch (e) {
        if (ctrl.signal.aborted || jobs.get(j.key) !== j || (bound && j.turn !== bound)) return;
        j.admitting = null;
        if (!bound && e?.message === 'FLOW_BUSY') {
          arm(j, Math.min(60000, 2000 * 2 ** Math.min(5, j.busy ?? 0)));
          j.busy = (j.busy ?? 0) + 1;
          return;
        }
        // Never replay a delivery of uncertain admission.
        if (bound) j.turn = null;
        j.due = now();
        pause(j.key, 'admission');
      }
    }, ms);
    j.timer?.unref?.();
  }
  function settle(key, turn, { status, action, next, delay = 5000, failure, unsafe }) {
    const j = jobs.get(key);
    if (!j || !turn || j.turn !== turn) return;
    const chat = j.chat;
    j.chat = false;
    j.turn = null;
    j.last = turn;
    if (unsafe) {
      j.due ??= now();
      j.next = '请先只读对账，不能重发未确认的操作。';
      return pause(key, 'reconcile');
    }
    if (status !== 'completed') {
      if (chat) {
        if (!j.paused) pause(key, 'interrupted');
        return;
      }
      if (status !== 'failed' || !j.next) return stop(key);
      if (failure === 'FUSED') j.errors = 5;
      if (transient.has(failure)) {
        if (++j.errors < 5) {
          j.due = now() + 2000 * 2 ** (j.errors - 1);
          arm(j);
          return;
        }
      }
      j.due = now();
      return pause(
        key,
        j.errors >= 5
          ? 'network'
          : failure === 'HTTP_429'
            ? 'rate'
            : failure === 'HTTP_401' || failure === 'HTTP_403'
              ? 'auth'
              : 'failed',
      );
    }
    if (action === 'complete') return stop(key);
    if (chat && !action) {
      arm(j);
      return;
    }
    j.errors = 0;
    if (action === 'wait') {
      j.waiting = true;
      j.due = null;
      return;
    }
    if (
      action !== 'continue' ||
      typeof next !== 'string' ||
      !next.trim() ||
      next.length > 512 ||
      !Number.isSafeInteger(delay) ||
      delay < 0
    )
      return stop(key);
    const due = now() + delay;
    if (!Number.isSafeInteger(due) || due > 8640000000000000) return pause(key, 'time');
    j.waiting = false;
    j.next = next;
    j.due = due;
    arm(j);
  }
  function refresh() {
    for (const j of jobs.values())
      if (j.timer !== undefined) {
        invalidate(j);
        arm(j);
      }
  }
  return {
    start,
    stop,
    settle,
    hold,
    join,
    inspect,
    pause,
    resume,
    refresh,
    paused: (key) => !!jobs.get(key)?.paused,
    success(key) {
      const j = jobs.get(key);
      if (j && !j.chat) j.errors = 0;
    },
    failedAttempt(key) {
      const j = jobs.get(key);
      return j && !j.chat ? ++j.errors : 0;
    },
    active: (key) => jobs.has(key),
    close: () => [...jobs.keys()].forEach(stop),
  };
}
