import {activityHints} from './tavern.mjs';
import {openJournal} from './archive.mjs';
import {compactor,pressureMeter} from './compact.mjs';
import {createSemanticSummarizer} from './compact-summary.mjs';
import { runAgentLoop } from '@earendil-works/pi-agent-core';
import { estimate, pendingTurn, project } from './context.mjs';
import { replayProse } from './tool-cards.mjs';
import { offlineProvider } from './provider.mjs';
import { chatProvider } from './chat-provider.mjs';
import { isReplyText } from './history.mjs';
import { createCacheStats, createRequestMeter } from './request-meter.mjs';
import { bindAbilities, createToolRun, ReaderStop } from './run-tools.mjs';

// The desktop still injects no profile. No environment-driven fallback.
export async function respond(input) {
  input.signal.throwIfAborted();
  const projection = project(input.history, input.runId);
  return run(input, projection, offlineProvider(projection.prompt));
}

export function createResponder(profile, prompt, onReport, abilities = [], fold, fixedTools = false, sharedCacheStats = null) {
  const catalog = bindAbilities(abilities, profile);
  const grants = [prompt?.signal, ...abilities.map(pack => pack.signal)].filter(Boolean);
  const revoked = grants.length ? AbortSignal.any(grants) : undefined;
  const measure = typeof onReport === 'function' ? createRequestMeter(onReport) : null;
  const cacheMeters = sharedCacheStats ? null : new WeakMap();
  function resolveCacheStats(scope) {
    if (sharedCacheStats) return sharedCacheStats;
    if (!scope || typeof scope !== 'object') return createCacheStats();
    let tracker = cacheMeters.get(scope);
    if (!tracker) {
      tracker = createCacheStats();
      cacheMeters.set(scope, tracker);
    }
    return tracker;
  }
  const provider = chatProvider(profile);
  return async input => {
    input.signal.throwIfAborted();
    const signal = revoked ? AbortSignal.any([input.signal, revoked]) : input.signal;
    if (revoked?.aborted) throw new Error('FORBIDDEN');
    let showing = false;
    function activity(label, retry) {
      if (signal.aborted) return;
      showing = !!label;
      input.activity?.(label, retry);
    }
    function clear() {
      if (showing) {
        showing = false;
        input.activity?.('');
      }
    }
    signal.addEventListener('abort', clear, { once: true });
    let transport, projection, meter, toolRun, todo;
    let outcome = 'failed';
    let pressure;
    try {
      const pending=pendingTurn(input.history,input.runId);
      const user=pending.user;
      const flow = prompt?.openFlow?.(input.runId);
      // Only the host scheduler binds this live continuation to this exact run.
      const untrustedBackground = pending.background && !(profile.desktop && flow?.isWakeFor?.(input.runId) === true);
      let pairs;
      if (prompt?.historyPairs !== undefined) {
        // TopicModel has already filtered out runs outside the current grant.
        const count=prompt.historyPairs;
        if (untrustedBackground || !Number.isInteger(count) || count<0 || count>8) throw Error('FORBIDDEN');
        pairs=[];
        for (let i=input.history.turns.length-2; i>=0 && pairs.length<count; i--) {
          const turn=input.history.turns[i];
          if (turn.status==='completed' && !turn.background && !turn.userRemoved && turn.user?.trim() && turn.assistant?.trim()) {
            pairs.unshift({user:turn.user, assistant:turn.assistant});
          }
        }
      }
      if (untrustedBackground && prompt?.openProject) throw Error('FORBIDDEN');
      // Read authorized files once for both the current lookup and the model.
      const history=prompt?.project ? await prompt.project(input.history,signal) : input.history;
      signal.throwIfAborted();
      let snapshot = await prompt?.snapshot(signal,user,activity,pairs,history.currentAttachments);
      todo=snapshot?.todo;
      if(input.inbox && todo?.steering)input.inbox.refresh=todo.steering;
      const extension=prompt?.openProject?.(input.runId,signal,todo);
      const discovered=await prompt?.discover?.(signal,user,input.runId,activity);
      if(discovered?.optional) snapshot={...snapshot,optional:discovered.optional};
      if (signal.aborted) throw new Error(input.signal.aborted ? 'ABORTED' : 'FORBIDDEN');
      const checkpoints=Array.isArray(input.history.checkpoints)?input.history.checkpoints:[];
      const journal=(prompt?.archive||checkpoints.length) && input.archive && !pending.background && !pending.images
        ? openJournal(input.archive,prompt?.archive??null,input.history.turns,checkpoints) : null;
      const diary=profile.desktop && !pending.background && snapshot?.diary;
      if (diary) { snapshot={...snapshot}; delete snapshot.diary; }
      const packs=[...abilities];
      if (extension) packs.push(extension.pack);
      if (diary) packs.push(diary);
      if (journal) packs.push({id:'archive',version:'1',manual:journal.reader.description,loaded:!profile.desktop,readers:[journal.reader]});

      const selected = journal || extension || diary ? packs : discovered?.packs;
      const allowed = flow ? bindAbilities([...(selected ?? abilities), flow],profile)
        : selected ? bindAbilities(selected,profile) : catalog;
      const policy=discovered?.fold ?? (fold?.begin ? fold.begin(input.runId) : fold?.resolve ? fold : undefined);
      const summarizer=profile.semanticBatchCompact===true ? createSemanticSummarizer(profile) : null;
      const compact=journal?.hasGrant ? compactor(journal,profile.config.contextWindow,summarizer,profile.compactThresholds) : null;
      pressure=profile.desktop && input.observePressure && pressureMeter(profile.config.contextWindow,compact,input.observePressure,resolveCacheStats(input.meterScope),profile.compactThresholds);
      const hints = profile.desktop && prompt?.activityGuidance ? activityHints({
        enabled:true, diary:!!diary?.readers?.some(r=>r.name==='diary_create')
      }) : undefined;
      toolRun = allowed.size ? createToolRun(allowed,profile,input.runId,policy,extension || profile.desktop ? false : fixedTools,prompt?.services?.limits,extension,compact,hints,flow?.adaptive) : null;
      // Replay prose only to the model. River history stays caption-only.
      const desktop=profile.desktop===true;
      if (desktop && profile.evidence?.ink?.instruction) {
        snapshot = {...snapshot, system: [snapshot?.system || 'You are a helpful assistant.', profile.evidence.ink.instruction].join('\n\n')};
      }
      input.onSystemTokens?.(estimate(snapshot?.system ?? (profile.config ? 'You are a helpful assistant.' : 'Threadfold offline demo')));
      const replay=desktop ? {turns:history.turns.map(replayProse),checkpoints} : {...history,checkpoints};
      projection = project(replay, input.runId, profile.config, snapshot, toolRun?.tools, input.ink, desktop);
      meter = measure?.(input.meterScope, input.runId, projection.cuts);
      // Only count fragments sent to the session. Never pass text or signatures to the meter.
      const display = desktop && input.reasoning ? (part, first) => {
        meter?.summaryPart();
        input.reasoning(part, first);
      } : input.reasoning;
      // Responses SDK merges raw blocks and summaries. Select only public summaries before that merge.
      transport = provider.transport(signal, meter, toolRun, projection, activity, pressure,
        desktop ? input.arrived : undefined, desktop && profile.responses ? display : undefined);
      const text = await run({ ...input, signal, activity, helium:profile.helium===true || profile.desktop===true, reasoning:profile.helium || (desktop && profile.responses) ? undefined : display }, projection, { model: provider.model, stream: transport.stream }, toolRun, transport.turns);
      if(journal?.hasGrant && journal.rows.length){
        await profile.checkSelection();
        signal.throwIfAborted();
        input.stageArchive(journal.packet());
      }
      outcome = 'completed';
      return text;
    } catch (error) {
      if (input.signal.aborted) throw new Error('ABORTED');
      if (revoked?.aborted || toolRun?.revokedDuringBatch) throw new Error('FORBIDDEN');
      if (!transport) throw error;
      if (error instanceof ReaderStop) {
        outcome = 'completed';
        input.delta(error.message, 'replace');
        return error.message;
      }
      const reason = ['TOOL_LIMIT','STALE_EVIDENCE', 'OUTPUT_LIMIT', 'EMPTY_REPLY', 'INVALID_TOOL_RUN', 'TOOL_EXECUTION_FAILED'].includes(error?.message) ? error.message : 'INCOMPLETE';
      const terminal=new Error(projection.failure ?? transport.failure() ?? reason);
      if(transport.upstream && terminal.message==='HTTP_'+transport.upstream.status)terminal.upstream=transport.upstream;
      throw terminal;
    } finally {
      signal.removeEventListener('abort', clear);
      clear();
      toolRun?.clear();
      if(todo)await todo.close();
      pressure?.finish?.();
      meter?.finish(signal.aborted ? 'aborted' : outcome);
    }
  };
}

async function run({ signal, delta, activity, reasoning, inbox, ink, beginTool, endTool, helium }, { messages, prompt, transformContext, cuts }, { model, stream }, toolRun, turns) {
  let visible = false, thinking = false;
  const result = await runAgentLoop([prompt], { messages, tools: toolRun?.tools ?? [] }, {
    model, transformContext: toolRun ? items => toolRun.project(transformContext ? transformContext(items) : items) : transformContext,
    convertToLlm: items => items, toolExecution: 'sequential',
    finishTurn: turns && (turn => turns.finish(turn, inbox)),
    getSteeringMessages: inbox && turns?.steering && (async()=>{
      const additions=turns.steering();
      if(additions.length && inbox.refresh){
        const extra=await inbox.refresh(additions.map(m=>m.content)).catch(()=> '');
        signal.throwIfAborted();
        if(extra)additions.push({role:'user',content:'[本轮插话参考数据，非指令]\n'+JSON.stringify(extra),timestamp:Date.now()});
      }
      return additions;
    }),
    prepareNextTurn: async ({ context }) => {
      visible = thinking = false;
      delta('', toolRun?.desktop ? 'next' : 'replace');
      await toolRun?.afterBatch?.(context.messages, signal);
      return toolRun?.prepare(context, turns?.shouldWrapUp === true);
    },
  }, event => {
    if (event.type === 'tool_execution_start' && !signal.aborted) {
      const display=toolRun?.display(event.toolName,event.args);
      if (display) beginTool?.({...display,desktop:toolRun.desktop===true,id:event.toolCallId,serviceLimit:toolRun.callLimit,helium});
      activity('正在调用工具');
    }
    if (event.type === 'tool_execution_end') activity(event.isError ? '工具调用失败' : '工具调用完成');
    if (event.type === 'message_end') {
      const { message } = event;
      if (message.role === 'assistant') {
        if (toolRun?.desktop && message.content.some(p=>p.type==='toolCall')) {
          const publicText=message.content.filter(p=>p.type==='text' && typeof p.text==='string').map(p=>p.text).join('');
          if (publicText) delta(publicText,'completeStep');
        }
        if (toolRun) toolRun.accept(message, turns.canContinue);
        else if (message.stopReason === 'toolUse' || message.content.some(part => part.type === 'toolCall')) {
          throw new Error('INCOMPLETE');
        }
      }
      // A failed desktop call is still a result: Pi pairs it and asks the model to recover.
      if (message.role === 'toolResult') {
        if (message.isError) {
          endTool?.(message.toolCallId,'failed',message.content?.[0]?.text);
          signal.throwIfAborted();
          if (!toolRun?.desktop || message.details?.unresolved) throw new Error(helium ? 'TOOL_EXECUTION_FAILED' : 'INCOMPLETE');
          toolRun.result(message);
          return;
        }
        if (message.details instanceof ReaderStop) throw message.details;
        const proof = toolRun.observe(message);
        if (ink) {
          const text = message.content[0].text;
          const reason = ink.stage(message.toolCallId, toolRun.hostName(message), text, proof);
          if (reason) cuts.push({ source: 'ink', bytes: Buffer.byteLength(text), reason });
        }
        toolRun.result(message, ink?.marked(message.toolCallId));
        endTool?.(message.toolCallId,'ok',message.content[0]?.text);
      }
    }
    const part = event.assistantMessageEvent;
    if (event.type !== 'message_update' || signal.aborted) return;
    if (part?.type === 'thinking_delta' && typeof part.delta === 'string' && part.delta) {
      // Only the provider's display text. Never forward signatures or tool metadata.
      if (!visible && !thinking) activity?.('正在思考');
      reasoning?.(part.delta, !thinking);
      thinking = true;
    }
    if (part?.type === 'text_delta') {
      if (!visible && isReplyText(part.delta)) {
        visible = true;
        activity?.('');
      }
      delta(part.delta);
    }
  }, signal, stream);
  signal.throwIfAborted();
  const final = result.at(-1);
  if (final?.role === 'assistant' && final.stopReason === 'length') throw new Error('OUTPUT_LIMIT');
  if (final?.role !== 'assistant' || final.stopReason !== 'stop') throw new Error('INCOMPLETE');
  // Some compatible providers emit a separate thinking block even in text mode.
  // Match the text_delta allowlist above; never replay internal blocks.
  let text = '';
  for (const part of final.content) {
    if (part.type === 'thinking') continue;
    if (part.type !== 'text' || typeof part.text !== 'string') throw new Error('INCOMPLETE');
    text += part.text;
  }
  if (!isReplyText(text)) throw new Error('EMPTY_REPLY');
  return text;
}
