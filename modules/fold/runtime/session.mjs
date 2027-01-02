import { randomUUID } from 'node:crypto';
import {validReport} from './upstream.mjs';
import {validFiles,sameFiles} from './file-refs.mjs';
import { canRegenerate, hasImages, isId, isReplyText, isText, sameImages } from './history.mjs';
import { respond } from './agent.mjs';
import { createInk } from './ink.mjs';
import { normalizeCompactionThresholds } from './compact.mjs';
import { effectiveHistoryTokens, planTurnCompaction } from './compact-summary.mjs';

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
  // Monotonic display time, not provider compute time. Do not attach to history snapshots.
  function pauseThought(run) {
    if (run.thoughtStart === undefined) return;
    run.thoughtSpans.at(-1).ms += performance.now() - run.thoughtStart;
    run.thoughtStart = undefined;
  }
  // Offsets refer to the bounded display-only string, never the persisted answer.
  function thoughtClock(id) {
    if (active?.runId !== id) return traces.get(id)?.clock;
    return active.thoughtSpans?.map(({start, afterCall, ms}, index, spans) => {
      const thinking = index === spans.length - 1 && active.thoughtStart !== undefined;
      const elapsedMs = Math.round(ms + (thinking ? performance.now() - active.thoughtStart : 0));
      return {start, afterCall, thinking, elapsedMs};
    });
  }
  let active, lastPressure, idleCompact;
  let closing = false;
  let revising;
  function cpStats() {
    const cps = history.checkpoints?.() ?? [];
    return {
      list: cps,
      checkpoints: cps.length,
      c1: cps.filter(c => c.tier === 'C1').length,
      c2: cps.filter(c => c.tier === 'C2').length,
    };
  }
  function abortIdleCompact() {
    idleCompact?.controller.abort('superseded');
  }
  function buildIdlePressure(prev, overrides = {}) {
    if (closing || !history.checkpoints) return undefined;
    const { list: cps, checkpoints, c1, c2 } = cpStats();
    const limit = executor.contextWindow ?? prev?.limit;
    if (!executor.canCompactTurns && !prev && !cps.length) return undefined;
    const doc = history.peek ? history.peek() : history.read();
    const { pressureRatio, urgentRatio } = normalizeCompactionThresholds(executor.compactThresholds);
    const sysTokens = executor.systemTokens ?? 0;
    const estimateTotal = sysTokens + effectiveHistoryTokens(doc.turns, cps);
    const plan = executor.canCompactTurns && limit
      ? planTurnCompaction(doc.turns, cps, limit, { manual: true, systemTokens: sysTokens, pressureRatio })
      : null;
    return {
      limit: limit ?? 32768,
      estimate: estimateTotal,
      actual: prev?.actual ?? null,
      // This remains a last-dispatch sample, not the idle transcript estimate.
      ...(prev?.breakdown ? { breakdown: prev.breakdown } : {}),
      cacheStats: executor.cacheStats ?? null,
      hop: prev?.hop ?? 0,
      runId: null,
      active: false,
      mode: 'idle',
      enabled: !!executor.canCompactTurns,
      pressureRatio,
      urgentRatio,
      canRequest: !idleCompact && !!plan,
      folded: prev?.folded ?? 0,
      t1: prev?.t1 ?? 0,
      t2: prev?.t2 ?? 0,
      checkpoints,
      c1,
      c2,
      manual: prev?.manual ?? null,
      ...overrides,
    };
  }
  function refreshIdlePressure(overrides) {
    if (active) return active.pressure;
    lastPressure = buildIdlePressure(lastPressure, overrides);
    return lastPressure;
  }
  function runIdleCompact(manual = true, throughRunId) {
    if (closing || active || revising || idleCompact || !history.commitCheckpoint || !executor.compactTurns) {
      return Promise.resolve({ ok: false, reason: 'BUSY' });
    }
    if (!executor.canCompactTurns) return Promise.resolve({ ok: false, reason: 'UNAVAILABLE' });
    const revision = history.revision;
    const doc = history.peek ? history.peek() : history.read();
    const cps = history.checkpoints?.() ?? [];
    const limit = executor.contextWindow ?? lastPressure?.limit ?? 32768;
    const sysTokens = executor.systemTokens ?? 0;
    const { pressureRatio } = normalizeCompactionThresholds(executor.compactThresholds);
    const plan = planTurnCompaction(doc.turns, cps, limit, { manual, throughRunId, systemTokens: sysTokens, pressureRatio });
    if (!plan) {
      if (manual) {
        lastPressure = buildIdlePressure(lastPressure, { manual: 'skipped' });
        try { notify({ type: 'pressure' }); } catch { /* disposed view */ }
      }
      return Promise.resolve({ ok: false, reason: 'NOT_NEEDED' });
    }
    const controller = new AbortController();
    const job = { controller, manual, done: null };
    idleCompact = job;
    if (manual) {
      lastPressure = buildIdlePressure(lastPressure, { manual: 'queued', canRequest: false });
      try { notify({ type: 'pressure' }); } catch { /* disposed view */ }
    }
    job.done = (async () => {
      try {
        const res = await executor.compactTurns({
          history: { turns: doc.turns, checkpoints: cps },
          manual, throughRunId,
          systemTokens: sysTokens,
          signal: controller.signal,
        });
        if (controller.signal.aborted || closing || active || revising || history.revision !== revision) {
          return { ok: false, reason: 'ABORTED' };
        }
        if (!res?.ok) {
          if (manual) {
            const reason = res?.reason ?? 'FAILED';
            lastPressure = buildIdlePressure(lastPressure, { manual: ['NO_GAIN', 'NOT_NEEDED'].includes(reason) ? 'skipped' : 'failed' });
          }
          return { ok: false, reason: res?.reason ?? 'FAILED' };
        }
        await history.commitCheckpoint(revision, res.checkpoint);
        lastPressure = buildIdlePressure(lastPressure, {
          actual: null, breakdown: undefined,
          manual: manual ? 'applied' : lastPressure?.manual ?? null,
        });
        return { ok: true, checkpoint: res.checkpoint };
      } catch {
        if (manual && !controller.signal.aborted) {
          lastPressure = buildIdlePressure(lastPressure, { manual: 'failed' });
        }
        return { ok: false, reason: controller.signal.aborted ? 'ABORTED' : 'FAILED' };
      } finally {
        if (idleCompact === job) idleCompact = undefined;
        if (!active && !closing) {
          lastPressure = buildIdlePressure(lastPressure);
          try { notify({ type: 'pressure' }); } catch { /* disposed view */ }
        }
      }
    })();
    return job.done;
  }
  async function revise(revision, turns, admitted, queued) {
    if (active || closing || revising) throw Error('BUSY');
    abortIdleCompact();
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
      if(run.retryLog) event.retryLog=structuredClone(run.retryLog);
      if (run.status === 'failed' && failures.has(run.runId)) event.failure = failures.get(run.runId);
      if (run.stopMode === 'retract') event.retracted = run.requestId;
    }
    if (run.replacing && type === 'started') event.replacing = true;
    if (run.replacing && !run.arrived && type === 'settled' && run.status !== 'completed') event.restored = true;
    try { notify(event); } catch { /* A disposed window is not a failed run. */ }
  }
  function buildLive() {
    const run = active;
    const live = run && run.phase !== 'starting' ? {
      runId: run.runId, seq: run.seq, phase: run.phase, text: run.text,
    } : null;
    if (live && run.phase === 'unsaved') live.storage = run.storage;
    if (live && run.activity) live.activity = run.activity;
    if (live && run.retryWait) live.retryWait={...run.retryWait};
    // Forge detail strings are immutable; don't re-serialize every receipt on every text delta.
    if (live && run.cards) live.cards = run.cards.map(c=>Object.hasOwn(c,'receipt') ? {...c} : structuredClone(c));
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
      if (hasTrace) copy.reasoning = traces.get(turn.runId).text;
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
      if (traces.has(turn.runId)) turn.reasoning = traces.get(turn.runId).text;
      if (turn.status === 'failed' && failures.has(turn.runId)) turn.failure = failures.get(turn.runId);
    }
    return { ...doc, live };
  }
  async function commit(run) {
    if(run.retryDispatched!==undefined){run.retryLog.at(-1).ms=Math.max(1,Math.round(performance.now()-run.retryDispatched));delete run.retryDispatched;}
    run.phase = 'saving';
    const replayIncomplete = run.desktop && !run.images && (!run.replacing || run.arrived) &&
      (run.status === 'failed' || run.stopMode === 'stop');
    run.compact=undefined;
    if(run.pressure){
      lastPressure={...run.pressure,active:false,canRequest:false,
        manual:run.pressure.manual==='queued'?'expired':run.pressure.manual};
    }
    try {
      await history.finish(run.runId, run.revision, run.status, run.text, run.stopMode, run.cards,run.archivePacket,
        run.status === 'completed' ? run.ink?.packet?.() : run.stoppedInk, failures.get(run.runId), replayIncomplete, run.upstream, run.retryLog);
      run.archivePacket=undefined;

    } catch (error) {
      const code = error.code ?? error.message;
      run.storage = ['EBUSY','EPERM','EACCES','ENOSPC','HISTORY_CHANGED','CONFLICT','INVALID_HISTORY','INVALID_MAILBOX','INVALID_STOP'].includes(code) ? code : 'STORAGE';
      run.phase = 'unsaved';
      publish(run, 'unsaved');
      return false;
    }
    const clock = thoughtClock(run.runId);
    active = undefined;
    if (run.status === 'completed' || run.arrived) {
      if (run.replacing && executor.retainReplay) {
        // Regeneration leaves an unchanged prefix. Drop only superseded IDs,
        // including transient UI state, never errors on earlier retained turns.
        const ids = history.retainedIds();
        executor.retainReplay(ids);
        for (const cache of [traces, failures]) {
          for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
        }
      }
    } else if (run.replacing) failures.delete(run.runId);
    if (run.status === 'completed' || replayIncomplete) run.commitReplay?.(run.runId);
    if (executor.canCompactTurns) lastPressure = buildIdlePressure(lastPressure);
    if (run.reasoning && run.text && run.status !== 'cancelled' && (!run.replacing || run.status === 'completed')) {
      traces.set(run.runId, {text:run.reasoning, clock});
      if (traces.size > 12) traces.delete(traces.keys().next().value);
    }
    try { run.ink?.settle(run.status === 'completed'); }
    finally { publish(run, 'settled'); }
    if (run.status === 'completed' && run.modelText === undefined && !run.images && !run.replacing && executor.canCompactTurns && !closing) {
      void runIdleCompact(false);
    }
    return true;
  }
  async function drive(run, { execute, revoked }) {
    const { signal } = run.controller;
    const revoke = () => run.controller.abort('stop');
    if (revoked?.aborted) revoke();
    else revoked?.addEventListener('abort', revoke, { once: true });
    const timer = deadline == null ? undefined : setTimeout(() => run.controller.abort('timeout'), deadline);
    const aborted = Promise.withResolvers();
    function activity(label, event) {
      if (active !== run || run.phase !== 'running' || (signal.aborted && label)) return;
      if (run.desktop && event) {
        const {type,ticket,attempt,status,elapsed}=event;
        if(type==='wait' && ticket!==run.retryTicket){
          run.retryTicket=ticket;
          run.retryWait={ticket,attempt,status,wait:event.wait,until:event.until,manual:event.manual};
          run.wakeRetry=event.wake;
          (run.retryLog??=[]).push({attempt,status,elapsed,waited:0,result:0,ms:0});
        }else if(ticket===run.retryTicket && type!=='wait'){
          const row=run.retryLog.at(-1);
          if(type==='ready'){
            row.waited=event.waited;
            run.retryWait={...run.retryWait,phase:'ready',manual:false};
            delete run.wakeRetry;
          }
          if(type==='dispatch'){
            run.retryDispatched=performance.now();
            run.retryWait={...run.retryWait,phase:'flight',manual:false};
          }
          if(type==='accepted') delete run.retryWait;
          if(type==='result'){row.result=status;row.ms=elapsed;delete run.retryDispatched;}
        }
      } else if(!label && run.retryWait){
        if(!run.retryWait.phase) run.retryLog.at(-1).waited=Math.max(0,run.retryWait.wait+Date.now()-run.retryWait.until);
        delete run.retryWait;delete run.wakeRetry;
      }
      if((run.activity ?? '')===label && !event)return;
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
      if (run.desktop) {
        const afterCall = run.cards?.at(-1)?.id;
        const spans = run.thoughtSpans ??= [];
        if (!spans.length || spans.at(-1).afterCall !== afterCall) {
          pauseThought(run);
          spans.push({start:prior.length, afterCall, ms:0});
          newStep = false; // The panel boundary replaces the paragraph separator.
        }
        run.thoughtStart ??= performance.now();
      }
      const next = prior + (prior && newStep ? '\n\n' : '') + chunk;
      run.reasoning = next.length > traceLimit
        ? next.slice(0, traceLimit).toWellFormed() + '\n…（思考内容过长，已截断）' : next;
      publish(run, 'text');
    }
    let arrival, flush, dirty = false, saving = false;
    function scheduleDraft() {
      if (!run.desktop || !history.saveDraft || !running(run.runId)) return;
      dirty = true;
      if (flush || saving) return;
      flush = setTimeout(async () => {
        flush = undefined;
        if (!running(run.runId)) return;
        saving = true;
        dirty = false;
        try {
          // A card consumes its preamble once. Never serialize the live run.
          const copy = {text:run.text, cards:run.cards?.slice(), openCard:run.openCard};
          if (copy.openCard) endCard(copy,copy.openCard.id,'cancelled');
          await history.saveDraft(run.runId,run.revision,copy.text.toWellFormed(),copy.cards,run.ink?.packet?.());
        } catch {
          dirty = true;
          console.warn('[Fold] reply recovery write pending');
        } finally {
          saving = false;
          if (dirty) scheduleDraft();
        }
      },1000);
      flush.unref?.();
    }
    function delta(chunk, mode) {
      if (!running(run.runId)) return;
      if (typeof chunk !== 'string') return run.controller.abort('invalid');
      if (run.activity && isReplyText(chunk)) run.activity = '';
      const paused = run.thoughtStart !== undefined && (mode === 'completeStep' || mode === 'next' || isReplyText(chunk));
      if (paused) pauseThought(run);
      // A rendered card consumes run.text once. A rejected/unrenderable call
      // has no card: retain its public preamble before the next hop instead.
      if (mode === 'next') {
        run.prefix=run.text?.trim() ? run.text+'\n\n' : '';
        chunk=run.prefix;
      } else if (mode === 'completeStep') chunk=(run.prefix??'')+chunk;
      if (mode === 'replace' || mode === 'next' || mode === 'completeStep') {
        if (run.text === chunk) {
          if (paused) publish(run, 'text');
          return;
        }
        run.text = chunk;
      } else run.text += chunk;
      scheduleDraft();
      publish(run, 'text');
    }
    try {
      signal.throwIfAborted();
      const input = { history: history.read(), runId: run.runId, signal, delta, activity, reasoning, meterScope };
      if (run.modelText!==undefined) input.history.turns.at(-1).user=run.modelText;
      else if(history.archive) {
        if (history.checkpoints) input.history.checkpoints = history.checkpoints();
        input.observePressure=(state,request)=>{
          if(!running(run.runId))return;
          const { checkpoints, c1, c2 } = cpStats();
          run.pressure={...state,runId:run.runId,active:true,mode:'run',checkpoints,c1,c2};run.compact=request;
          try{notify({type:'pressure',runId:run.runId});}catch{/* disposed view */}
        };
        input.archive=history.archive;
        input.stageArchive=packet=>{if(!signal.aborted && active===run)run.archivePacket=packet;};
      }
      if (run.desktop && run.replacing) input.arrived = () => {
        if (!running(run.runId)) throw Error('ABORTED');
        return arrival ??= history.arrived(run.runId,run.revision).then(()=>{ run.arrived = true; });
      };
      input.beginTool = call => {
        if (!running(run.runId)) return;
        const thinking = run.thoughtStart !== undefined;
        pauseThought(run);
        beginCard(run,call);
        scheduleDraft();
        if (thinking) publish(run, 'text');
      };
      input.endTool = (id, state, receipt) => {
        if (running(run.runId) && endCard(run,id,state,receipt)) { scheduleDraft(); publish(run,'receipt'); }
      };
      if (run.inbox) input.inbox = run.inbox;
      else if(run.desktop && history.promoteInputs) input.inbox={
        async take(){
          if(!running(run.runId) || run.openCard || (run.replacing && !run.arrived))return;
          run.promotion=history.promoteInputs(run.runId,run.revision,run.text,run.cards,signal);
          const promoted=await run.promotion;
          run.promotion=undefined;
          if(!promoted)return;
          const {entries,replayIds}=promoted;
          for(const id of replayIds)run.commitReplay?.(id);
          const tail=entries.at(-1);
          Object.assign(run,{revision:run.revision+1,requestId:tail.requestId,user:tail.user,files:undefined,text:'',prefix:'',cards:undefined,reasoning:undefined,thoughtSpans:undefined,thoughtStart:undefined,steered:true});
          publish(run,'revised');
          return {messages:entries.map(e=>({role:'user',content:e.user,timestamp:Date.now()})),dispatched(){},delivered(){}};
        }
      };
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
        if (run.desktop && validReport(error.upstream) && code==='HTTP_'+error.upstream.status) {
          run.upstream=error.upstream;
          failures.set(run.runId,code);
        } else if (publicFailures.has(code) || (typeof code === 'string' && /^HTTP_5\d\d$/.test(code))) {
          failures.set(run.runId, code);
        }
      }
      if (run.desktop && closing && !revoked?.aborted && run.status === 'cancelled') run.stopMode ??= 'stop';
      if ((run.status === 'cancelled' && run.stopMode !== 'stop') || !isReplyText(run.text)) run.text = '';
      else run.text = run.text.toWellFormed();
    } finally {
      clearTimeout(flush);
      // Await durable admission before finalizing a concurrent stop.
      if (arrival) await arrival.catch(()=>{});
      pauseThought(run);
      if(run.promotion) await run.promotion.catch(()=>{});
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
  function dispatch(input, target, admission) {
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
    abortIdleCompact();
    const binding = bindRun();
    if (ink?.policy !== binding.ink || ink?.revoked !== binding.revoked) {
      ink?.clear();
      ink = binding.ink ? createInk(binding.ink, binding.revoked) : undefined;
    }
    const run = { requestId, user, files, ...(images ? { images } : {}), runId: randomUUID(), controller: new AbortController(),
      revision: revision + 1, phase: 'starting', seq: 0, text: '', admittedAt:performance.now() };
    // Host-only, not serialized or supplied by a renderer. Bind once to this run, never to the intent ID.
    admission?.onRun?.(run.runId);
    run.modelText=input.modelText;
    run.replacing = !!target;
    run.desktop = binding.desktop === true && run.modelText === undefined;
    if (run.modelText === undefined && !images) {
      run.commitReplay = binding.commitReplay;
    }
    lastPressure=undefined;
    active = run;
    const begin = target ? history.regenerate(revision, target, run.runId)
      : history.begin({ requestId, user, files, background:run.modelText!==undefined, ...(images ? { images } : {}), revision }, run.runId);
    run.ack = begin.then(published => {
      // Preview stops wait for a run ID. File contention must not consume the
      // retract window while the question isn't yet durably admitted.
      if (published?.delayedAdmission) run.admittedAt = performance.now();
      if (admission?.signal?.aborted || binding.revoked?.aborted || run.controller.signal.aborted) {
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
    const retract = !run.promotion && !run.steered && run.modelText===undefined && !run.replacing && within > 0 && performance.now()-run.admittedAt <= within;
    run.stopMode = retract ? 'retract' : 'stop';
    if (!retract && run.desktop && !run.images) run.stoppedInk = run.ink?.packet?.();
    run.controller.abort('stop');
    if (!await run.done) return { success:false, code:'UNSAVED', error:'UNSAVED' };
    return { success:true, stale:false, retracted:retract };
  }
  function stop(runId) {
    if (active?.runId !== runId || active?.phase !== 'running') return false;
    active.controller.abort('stop');
    return true;
  }
  function retryNow(runId,ticket){
    if(!active||active.runId!==runId||active.phase!=='running'||active.retryWait?.ticket!==ticket)return false;
    return active.wakeRetry?.()===true;
  }
  function retry(runId) {
    if (active?.phase !== 'unsaved' || active.runId !== runId) return false;
    return active.done = commit(active);
  }
  async function close() {
    closing = true;
    abortIdleCompact();
    if (active?.desktop && !active.images && running(active.runId)) active.stoppedInk = active.ink?.packet?.();
    ink?.clear();
    ink = undefined;
    if (idleCompact?.done) await idleCompact.done;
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
    if (!canRegenerate(turn)) return { error: 'INVALID' };
    return dispatch({ requestId: turn.requestId, user: turn.user, files:turn.files, revision }, target);
  }
  return { snapshot, peekSnapshot, thoughtClock, send: (input, admission) => dispatch(input, undefined, admission), revise, regenerate, steer, requestContinuation, stop, stopNative, retryNow, retry, close, resume,
    mailbox: history.mailbox, updateMailbox: history.updateMailbox,
    questionAge(id) { return active?.runId === id && !active.replacing ? Math.max(0, Math.floor(performance.now()-active.admittedAt)) : 30001; },
    get pressure(){return active?.pressure??lastPressure;},
    refreshIdlePressure,
    abortIdleCompact,
    compactIdle: runIdleCompact,
    compact(id,hop){return !closing&&running(id)&&active.compact?.(hop)===true;},
    get activeRunId() { return active?.runId; } };
}
