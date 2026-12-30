import { randomUUID } from 'node:crypto';
import {validFiles,sameFiles} from './file-refs.mjs';
import { hasImages, isId, isReplyText, isText, sameImages } from './history.mjs';
import { respond } from './agent.mjs';
import { createInk } from './ink.mjs';

// Never forward raw exceptions, response bodies or provider diagnostics.
const publicFailures = new Set(['SERVICE_PROTOCOL','SERVICE_TIMEOUT','SERVICE_UNAVAILABLE','TOOL_LIMIT','TIMEOUT','INVALID_RESPONSE','RESPONSE_LIMIT','STALE_EVIDENCE', 'OUTPUT_LIMIT', 'CONTEXT_LIMIT', 'INVALID_STREAM',
  'GATEWAY_ERROR', 'FORBIDDEN', 'INCOMPLETE', 'EMPTY_REPLY', 'INVALID_TOOL_RUN', 'TOOL_EXECUTION_FAILED', 'PROMPT_TIMEOUT', 'PROMPT_UNAVAILABLE',
  'INVALID_AGENT', 'INVALID_PROMPT', 'PROMPT_LIMIT', 'PROMPT_CYCLE',
  'HTTP_400', 'HTTP_401', 'HTTP_403', 'HTTP_404', 'HTTP_408', 'HTTP_413', 'HTTP_422', 'HTTP_429']);

// Private to one bound Run. Acceptance is not an acknowledgement from the server.
function createInbox(remaining) {
  const receipts = new Map();
  let queued = [];
  let requested = false;
  function steer(inputId, user) {
    if (!isId(inputId) || !isText(user)) return { error: 'INVALID' };
    const prior = receipts.get(inputId);
    if (prior) return prior.user === user ? prior.ack : { error: 'CONFLICT' };
    if (!remaining) return { error: 'FORBIDDEN' };
    const { resolve, promise } = Promise.withResolvers();
    const ack = Object.freeze({ accepted: true, delivery: promise });
    receipts.set(inputId, { user, ack, resolve });
    queued.push(inputId);
    return ack;
  }
  function take() {
    if (!requested && !queued.length) return;
    const ids = queued;
    queued = [];
    requested = false;
    remaining--;
    return {
      messages: ids.map(id => ({ role: 'user', content: receipts.get(id).user, timestamp: Date.now() })),
      dispatched() {
        for (const id of ids) receipts.get(id).sent = true;
      },
      delivered() {
        for (const id of ids) {
          const entry = receipts.get(id);
          entry.resolve({ delivered: true });
          entry.resolve = undefined;
        }
      },
    };
  }
  function close() {
    for (const { resolve, user, sent } of receipts.values()) resolve?.({ delivered: sent ? null : false, user });
    receipts.clear();
  }
  return { steer, take, close, request() { return requested = remaining > 0; } };
}

import { beginCard, endCard } from './tool-cards.mjs';

// One instance per registered scope. No writer other than this session.
export function createSession(history, notify = () => {}, executor = respond, deadline) {
  let ink;
  // Fixed executors (offline and tests) and a desktop binding share one dispatch path.
  const bindRun = typeof executor === 'function' ? () => ({ execute: executor }) : executor.bindRun;
  // Identity only; no topic name, path or durable telemetry ID.
  const meterScope = Object.freeze({});
  // Only overlay the cloned UI snapshot; never modify persisted turns.
  const failures = new Map();
  // Ephemeral display only. Bound both the per-frame IPC payload and the topic cache.
  const traces = new Map();
  const traceLimit = 65536;
  let active, lastPressure;
  let closing = false;
  let revising;
  async function revise(revision, turns, admitted, queued) {
    if (active || closing || revising) throw Error('BUSY');
    revising = history.revise(revision, turns, admitted, queued);
    try {
      await revising;
      executor.retainReplay?.(history.retainedIds({replayOnly:true}));
      lastPressure=undefined;
      traces.clear(); failures.clear(); ink?.clear(); ink = undefined;
      notify({ type: 'revised' });
    } finally { revising = undefined; }
  }
  function publish(run, type) {
    const event = { type, runId: run.runId, seq: ++run.seq };
    if (type === 'settled') {
      event.status = run.status;
      if (run.status === 'failed' && failures.has(run.runId)) event.failure = failures.get(run.runId);
      if (run.stopMode === 'retract') event.retracted = run.requestId;
    }
    if (run.replacing && type === 'started') event.replacing = true;
    if (run.replacing && type === 'settled' && run.status !== 'completed') event.restored = true;
    try { notify(event); } catch { /* A disposed window is not a failed run. */ }
  }
  function buildLive() {
    const run = active;
    const live = run && run.phase !== 'starting' ? {
      runId: run.runId, seq: run.seq, phase: run.phase, text: run.text,
    } : null;
    if (live && run.phase === 'unsaved') live.storage = run.storage;
    if (live && run.activity) live.activity = run.activity;
    if (live && run.cards) live.cards = structuredClone(run.cards);
    if (live && run.reasoning) live.reasoning = run.reasoning;
    return live;
  }
  function peekSnapshot(known) {
    const live = buildLive();
    if (known !== undefined && known === history.revision) return { revision: known, live };
    if (!history.peek) return snapshot(known);
    const doc = history.peek();
    if (traces.size === 0 && failures.size === 0) return { ...doc, live };
    const turns = doc.turns.map(turn => {
      const hasTrace = traces.has(turn.runId);
      const hasFail = turn.status === 'failed' && failures.has(turn.runId);
      if (!hasTrace && !hasFail && turn.failure === undefined && turn.reasoning === undefined) return turn;
      const copy = { ...turn };
      delete copy.failure;
      delete copy.reasoning;
      if (hasTrace) copy.reasoning = traces.get(turn.runId);
      if (hasFail) copy.failure = failures.get(turn.runId);
      return copy;
    });
    return { ...doc, turns, live };
  }
  function snapshot(known) {
    const live = buildLive();
    if (known !== undefined && known === history.revision) return { revision: known, live };
    const doc = history.read();
    for (const turn of doc.turns) {
      delete turn.failure;
      delete turn.reasoning;
      if (traces.has(turn.runId)) turn.reasoning = traces.get(turn.runId);
      if (turn.status === 'failed' && failures.has(turn.runId)) turn.failure = failures.get(turn.runId);
    }
    return { ...doc, live };
  }
  async function commit(run) {
    run.phase = 'saving';
    run.compact=undefined;
    if(run.pressure)lastPressure={...run.pressure,active:false,canRequest:false,
      manual:run.pressure.manual==='queued'?'expired':run.pressure.manual};
    try {
      await history.finish(run.runId, run.revision, run.status, run.text, run.stopMode, run.cards,run.archivePacket,
        run.status === 'completed' ? run.ink?.packet?.() : undefined);
      run.archivePacket=undefined;

    } catch (error) {
      const code = error.code ?? error.message;
      run.storage = ['EBUSY','EPERM','EACCES','ENOSPC','HISTORY_CHANGED','CONFLICT','INVALID_HISTORY','INVALID_MAILBOX','INVALID_STOP'].includes(code) ? code : 'STORAGE';
      run.phase = 'unsaved';
      publish(run, 'unsaved');
      return false;
    }
    active = undefined;
    if (run.status === 'completed') {
      if (run.replacing && executor.retainReplay) {
        // Regeneration leaves an unchanged prefix. Drop only superseded IDs,
        // including transient UI state, never errors on earlier retained turns.
        const ids = history.retainedIds();
        executor.retainReplay(ids);
        for (const cache of [traces, failures]) {
          for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
        }
      }
      run.commitReplay?.(run.runId);
    } else if (run.replacing) failures.delete(run.runId);
    if (run.reasoning && run.text && run.status !== 'cancelled' && (!run.replacing || run.status === 'completed')) {
      traces.set(run.runId, run.reasoning);
      if (traces.size > 12) traces.delete(traces.keys().next().value);
    }
    try { run.ink?.settle(run.status === 'completed'); }
    finally { publish(run, 'settled'); }
    return true;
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
    function reasoning(chunk, newStep) {
      if (!running(run.runId) || !chunk || typeof chunk !== 'string') return;
      const prior = run.reasoning ?? '';
      if (prior.length > traceLimit) return;
      const next = prior + (prior && newStep ? '\n\n' : '') + chunk;
      run.reasoning = next.length > traceLimit
        ? next.slice(0, traceLimit).toWellFormed() + '\n…（思考内容过长，已截断）' : next;
      publish(run, 'text');
    }
    function delta(chunk, mode) {
      if (!running(run.runId)) return;
      if (typeof chunk !== 'string') return run.controller.abort('invalid');
      if (run.activity && isReplyText(chunk)) run.activity = '';
      // A rendered card consumes run.text once. A rejected/unrenderable call
      // has no card: retain its public preamble before the next hop instead.
      if (mode === 'next') {
        run.prefix=run.text?.trim() ? run.text+'\n\n' : '';
        chunk=run.prefix;
      } else if (mode === 'completeStep') chunk=(run.prefix??'')+chunk;
      if (mode === 'replace' || mode === 'next' || mode === 'completeStep') {
        if (run.text === chunk) return;
        run.text = chunk;
      } else run.text += chunk;
      publish(run, 'text');
    }
    try {
      signal.throwIfAborted();
      const input = { history: history.read(), runId: run.runId, signal, delta, activity, reasoning, meterScope };
      if (run.modelText!==undefined) input.history.turns.at(-1).user=run.modelText;
      else if(history.archive) {
        input.observePressure=(state,request)=>{
          if(!running(run.runId))return;
          run.pressure={...state,runId:run.runId,active:true};run.compact=request;
          try{notify({type:'pressure',runId:run.runId});}catch{/* disposed view */}
        };
        input.archive=history.archive;
        input.stageArchive=packet=>{if(!signal.aborted && active===run)run.archivePacket=packet;};
      }
      input.beginTool = call => { if (running(run.runId)) beginCard(run, call); };
      input.endTool = (id, state, receipt) => {
        if (running(run.runId) && endCard(run,id,state,receipt)) publish(run,'receipt');
      };
      if (run.inbox) input.inbox = run.inbox;
      if (ink) input.ink = run.ink = ink.begin(run.runId, signal, history.inkPackets?.());
      const answer = await Promise.race([aborted.promise, execute(input)]);
      signal.throwIfAborted();
      if (!isReplyText(answer)) throw new Error('EMPTY_REPLY');
      run.text = (run.prefix??'') + answer;
      run.status = 'completed';
    } catch (error) {
      run.status = signal.reason === 'stop' ? 'cancelled' : 'failed';
      if (signal.reason === 'timeout') failures.set(run.runId, 'TIMEOUT');
      else if (!signal.aborted && error instanceof Error) {
        const code = error.message;
        if (publicFailures.has(code) || (typeof code === 'string' && /^HTTP_5\d\d$/.test(code))) {
          failures.set(run.runId, code);
        }
      }
      if ((run.status === 'cancelled' && run.stopMode !== 'stop') || !isReplyText(run.text)) run.text = '';
    } finally {
      if (run.openCard) endCard(run, run.openCard.id, signal.aborted ? 'cancelled' : 'failed');
      if (run.status === 'cancelled' && run.stopMode !== 'stop') delete run.cards;
      run.inbox?.close();
      if (run.activity) activity('');
      clearTimeout(timer);
      revoked?.removeEventListener('abort', revoke);
      signal.removeEventListener('abort', interrupt);
    }
    return commit(run);
  }
  function dispatch(input, target) {
    if (closing) return { error: 'CLOSED' };
    if (revising || (target && active)) return { error: 'BUSY' };
    const { requestId, user, images, files, revision } = input;
    const validContent = files!==undefined ? images===undefined && validFiles(files) && (isText(user) || user==='') : images === undefined
      ? isText(user)
      : (hasImages(images) && typeof user === 'string' && (isText(user) || user === ''));
    if (!isId(requestId) || !validContent || !Number.isSafeInteger(revision) || revision < 0) return { error: 'INVALID' };
    if (active?.requestId === requestId) {
      return (active.user === user && sameImages(active.images, images) && sameFiles(active.files,files)) ? active.ack : { error: 'CONFLICT' };
    }
    const prior = !target && history.receipt(requestId, user, images, files);
    if (prior) return prior;
    if (active) return { error: active.phase === 'unsaved' ? 'UNSAVED' : 'BUSY' };
    if (revision !== history.revision) return { error: 'STALE' };
    const binding = bindRun();
    if (ink?.policy !== binding.ink || ink?.revoked !== binding.revoked) {
      ink?.clear();
      ink = binding.ink ? createInk(binding.ink, binding.revoked) : undefined;
    }
    const run = { requestId, user, files, ...(images ? { images } : {}), runId: randomUUID(), controller: new AbortController(),
      revision: revision + 1, phase: 'starting', seq: 0, text: '', admittedAt:performance.now() };
    run.modelText=input.modelText;
    run.replacing = !!target;
    if (run.modelText === undefined && !images) run.commitReplay = binding.commitReplay;
    lastPressure=undefined;
    active = run;
    const begin = target ? history.regenerate(revision, target, run.runId)
      : history.begin({ requestId, user, files, background:run.modelText!==undefined, ...(images ? { images } : {}), revision }, run.runId);
    run.ack = begin.then(published => {
      // Preview stops wait for a run ID. File contention must not consume the
      // retract window while the question isn't yet durably admitted.
      if (published?.delayedAdmission) run.admittedAt = performance.now();
      if (binding.revoked?.aborted || run.controller.signal.aborted) {
        run.status = 'cancelled';
        run.done = commit(run);
      } else {
        if (Number.isSafeInteger(binding.continuations) && binding.continuations > 0) {
          run.inbox = createInbox(binding.continuations);
        }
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
  function running(runId) {
    return active?.phase === 'running' && active.runId === runId && !active.controller.signal.aborted;
  }
  function steer({ runId, inputId, user }) {
    if (!running(runId)) return { error: 'STALE' };
    return active.inbox?.steer(inputId, user) ?? { error: 'FORBIDDEN' };
  }
  function requestContinuation(runId) {
    return running(runId) && !!active.inbox?.request();
  }
  async function stopNative(runId, within) {
    const run = active;
    if (!run || run.runId !== runId || !running(runId)) return { success:true, stale:true };
    const retract = run.modelText===undefined && !run.replacing && within > 0 && performance.now()-run.admittedAt <= within;
    run.stopMode = retract ? 'retract' : 'stop';
    run.controller.abort('stop');
    if (!await run.done) return { success:false, code:'UNSAVED', error:'UNSAVED' };
    return { success:true, stale:false, retracted:retract };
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
    ink?.clear();
    ink = undefined;
    if (revising) await revising;
    const run = active;
    if (!run) return true;
    if (['starting', 'running'].includes(run.phase)) run.controller.abort('stop');
    await run.ack;
    return run.done ?? true;
  }
  function resume() { closing = false; }
  // Unlike the public snapshot, this includes the pending disk write before ACK.
  function regenerate(target, revision) {
    const turn = history.read().turns.find(t => t.runId === target);
    if (!turn || turn.status !== 'completed' || turn.userRemoved || turn.images) return { error: 'INVALID' };
    return dispatch({ requestId: turn.requestId, user: turn.user, files:turn.files, revision }, target);
  }
  return { snapshot, peekSnapshot, send: input => dispatch(input), revise, regenerate, steer, requestContinuation, stop, stopNative, retry, close, resume,
    mailbox: history.mailbox, updateMailbox: history.updateMailbox,
    questionAge(id) { return active?.runId === id && !active.replacing ? Math.max(0, Math.floor(performance.now()-active.admittedAt)) : 30001; },
    get pressure(){return lastPressure??active?.pressure;},
    compact(id,hop){return !closing&&running(id)&&active.compact?.(hop)===true;},
    get activeRunId() { return active?.runId; } };
}
