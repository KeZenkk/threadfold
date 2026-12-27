import { randomUUID } from 'node:crypto';
import { hasImages, isId, isText, sameImages } from './history.mjs';
import { respond } from './agent.mjs';

// Never forward raw exceptions, response bodies or provider diagnostics.
const publicFailures = new Set(['OUTPUT_LIMIT', 'CONTEXT_LIMIT', 'INVALID_STREAM',
  'GATEWAY_ERROR', 'FORBIDDEN', 'INCOMPLETE', 'PROMPT_TIMEOUT', 'PROMPT_UNAVAILABLE',
  'HTTP_401', 'HTTP_403', 'HTTP_404', 'HTTP_429']);

// One instance per registered scope. No writer other than this session.
export function createSession(history, notify = () => {}, executor = respond, deadline) {
  // Fixed executors (offline and tests) and a desktop binding share one dispatch path.
  const bindRun = typeof executor === 'function' ? () => ({ execute: executor }) : executor.bindRun;
  // Identity only; no topic name, path or durable telemetry ID.
  const meterScope = Object.freeze({});
  // Only overlay the cloned UI snapshot; never modify persisted turns.
  const failures = new Map();
  let active;
  let closing = false;
  function publish(run, type) {
    const event = { type, runId: run.runId, seq: ++run.seq };
    try { notify(event); } catch { /* A disposed window is not a failed run. */ }
  }
  function snapshot(known) {
    const run = active;
    const live = run && run.phase !== 'starting' ? {
      runId: run.runId, seq: run.seq, phase: run.phase, text: run.text,
    } : null;
    if (live && run.activity) live.activity = run.activity;
    if (known !== undefined && known === history.revision) return { revision: known, live };
    const doc = history.read();
    for (const turn of doc.turns) {
      delete turn.failure;
      if (turn.status === 'failed' && failures.has(turn.runId)) turn.failure = failures.get(turn.runId);
    }
    return { ...doc, live };
  }
  async function commit(run) {
    run.phase = 'saving';
    try {
      await history.finish(run.runId, run.revision, run.status, run.text);
      active = undefined;
      publish(run, 'settled');
      return true;
    } catch {
      run.phase = 'unsaved';
      publish(run, 'unsaved');
      return false;
    }
  }
  async function drive(run, { execute, revoked }) {
    const { signal } = run.controller;
    const revoke = () => run.controller.abort('stop');
    if (revoked?.aborted) revoke();
    else revoked?.addEventListener('abort', revoke, { once: true });
    const timer = deadline == null ? undefined : setTimeout(() => run.controller.abort('timeout'), deadline);
    const aborted = Promise.withResolvers();
    function activity(label) {
      if (active !== run || run.phase !== 'running' || (signal.aborted && label) || (run.activity ?? '') === label) return;
      run.activity = label;
      publish(run, 'activity');
    }
    const interrupt = () => {
      aborted.resolve(null);
      if (run.activity) activity('');
    };
    signal.addEventListener('abort', interrupt, { once: true });
    function delta(chunk) {
      if (active !== run || signal.aborted || run.phase !== 'running') return;
      if (typeof chunk !== 'string') return run.controller.abort('invalid');
      if (run.activity && chunk) run.activity = '';
      run.text += chunk;
      publish(run, 'text');
    }
    try {
      signal.throwIfAborted();
      const answer = await Promise.race([aborted.promise, execute({ history: history.read(), runId: run.runId, signal, delta, activity, meterScope })]);
      signal.throwIfAborted();
      if (!isText(answer)) throw new Error('INVALID_REPLY');
      run.text = answer;
      run.status = 'completed';
    } catch (error) {
      run.status = signal.reason === 'stop' ? 'cancelled' : 'failed';
      if (signal.reason === 'timeout') failures.set(run.runId, 'TIMEOUT');
      else if (!signal.aborted && error instanceof Error) {
        const code = error.message;
        if (publicFailures.has(code)) failures.set(run.runId, code);
        else if (typeof code === 'string' && /^HTTP_5\d\d$/.test(code)) failures.set(run.runId, 'HTTP_5XX');
      }
      if (run.status === 'cancelled') run.text = '';
    } finally {
      if (run.activity) activity('');
      clearTimeout(timer);
      revoked?.removeEventListener('abort', revoke);
      signal.removeEventListener('abort', interrupt);
    }
    return commit(run);
  }
  function send(input) {
    if (closing) return { error: 'CLOSED' };
    const { requestId, user, images, revision } = input;
    const validContent = images === undefined
      ? isText(user)
      : (hasImages(images) && typeof user === 'string' && (isText(user) || user === ''));
    if (!isId(requestId) || !validContent || !Number.isSafeInteger(revision) || revision < 0) return { error: 'INVALID' };
    if (active?.requestId === requestId) {
      return (active.user === user && sameImages(active.images, images)) ? active.ack : { error: 'CONFLICT' };
    }
    const prior = history.receipt(requestId, user, images);
    if (prior) return prior;
    if (active) return { error: active.phase === 'unsaved' ? 'UNSAVED' : 'BUSY' };
    if (revision !== history.revision) return { error: 'STALE' };
    const binding = bindRun();
    const run = { requestId, user, ...(images ? { images } : {}), runId: randomUUID(), controller: new AbortController(),
      revision: revision + 1, phase: 'starting', seq: 0, text: '' };
    active = run;
    run.ack = history.begin({ requestId, user, ...(images ? { images } : {}), revision }, run.runId).then(() => {
      if (binding.revoked?.aborted || run.controller.signal.aborted) {
        run.status = 'cancelled';
        run.done = commit(run);
      } else {
        run.phase = 'running';
        publish(run, 'started');
        run.done = drive(run, binding);
      }
      return { runId: run.runId, revision: run.revision, status: 'pending' };
    }, error => {
      active = undefined;
      return { error: error.code === 'ENOSPC' ? 'FULL' : 'STORAGE' };
    });
    return run.ack;
  }
  function stop(runId) {
    if (active?.runId !== runId || active?.phase !== 'running') return false;
    active.controller.abort('stop');
    return true;
  }
  function retry(runId) {
    if (active?.phase !== 'unsaved' || active.runId !== runId) return false;
    return active.done = commit(active);
  }
  async function close() {
    closing = true;
    const run = active;
    if (!run) return true;
    if (['starting', 'running'].includes(run.phase)) run.controller.abort('stop');
    await run.ack;
    return run.done ?? true;
  }
  function resume() { closing = false; }
  // Unlike the public snapshot, this includes the pending disk write before ACK.
  return { snapshot, send, stop, retry, close, resume, get activeRunId() { return active?.runId; } };
}
