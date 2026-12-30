import { runAgentLoop } from '@earendil-works/pi-agent-core';
import { pendingTurn, project } from './context.mjs';
import { offlineProvider } from './provider.mjs';
import { chatProvider } from './chat-provider.mjs';
import { isReplyText } from './history.mjs';
import { createRequestMeter } from './request-meter.mjs';
import { bindAbilities, createToolRun, ReaderStop } from './run-tools.mjs';

// The desktop still injects no profile. No environment-driven fallback.
export async function respond(input) {
  input.signal.throwIfAborted();
  const projection = project(input.history, input.runId);
  return run(input, projection, offlineProvider(projection.prompt));
}

export function createResponder(profile, prompt, onReport, abilities = [], fold, fixedTools = false) {
  const catalog = bindAbilities(abilities, profile);
  const grants = [prompt?.signal, ...abilities.map(pack => pack.signal)].filter(Boolean);
  const revoked = grants.length ? AbortSignal.any(grants) : undefined;
  const measure = typeof onReport === 'function' ? createRequestMeter(onReport) : null;
  const provider = chatProvider(profile);
  return async input => {
    input.signal.throwIfAborted();
    const signal = revoked ? AbortSignal.any([input.signal, revoked]) : input.signal;
    if (revoked?.aborted) throw new Error('FORBIDDEN');
    let showing = false;
    function activity(label) {
      if (signal.aborted) return;
      showing = !!label;
      input.activity?.(label);
    }
    function clear() {
      if (showing) {
        showing = false;
        input.activity?.('');
      }
    }
    signal.addEventListener('abort', clear, { once: true });
    let transport, projection, meter, toolRun;
    let outcome = 'failed';
    try {
      const user=pendingTurn(input.history,input.runId).user;
      let snapshot = await prompt?.snapshot(signal,user,activity);
      const discovered=await prompt?.discover?.(signal,user,input.runId,activity);
      if(discovered?.optional) snapshot={...snapshot,optional:discovered.optional};
      if (signal.aborted) throw new Error(input.signal.aborted ? 'ABORTED' : 'FORBIDDEN');
      const allowed=discovered ? bindAbilities(discovered.packs,profile) : catalog;
      const policy=discovered?.fold ?? (fold?.begin ? fold.begin(input.runId) : fold);
      toolRun = allowed.size ? createToolRun(allowed,profile,input.runId,policy,fixedTools,prompt?.services?.limits) : null;
      const history=prompt?.project ? await prompt.project(input.history,signal) : input.history;
      signal.throwIfAborted();
      projection = project(history, input.runId, profile.config, snapshot, toolRun?.tools, input.ink);
      meter = measure?.(input.meterScope, input.runId, projection.cuts);
      transport = provider.transport(signal, meter, toolRun, projection, activity);
      const text = await run({ ...input, signal, activity, helium:profile.helium===true || profile.desktop===true, reasoning:(profile.helium || profile.desktop) ? undefined : input.reasoning }, projection, { model: provider.model, stream: transport.stream }, toolRun, transport.turns);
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
      const reason = ['TOOL_LIMIT','STALE_EVIDENCE', 'OUTPUT_LIMIT', 'EMPTY_REPLY'].includes(error?.message) ? error.message : 'INCOMPLETE';
      throw new Error(projection.failure ?? transport.failure() ?? reason);
    } finally {
      signal.removeEventListener('abort', clear);
      clear();
      toolRun?.clear();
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
    getSteeringMessages: inbox && turns?.steering,
    prepareNextTurn: ({ context }) => {
      visible = thinking = false;
      delta('', 'replace');
      return toolRun?.prepare(context);
    },
  }, event => {
    if (event.type === 'tool_execution_start' && !signal.aborted) {
      beginTool?.({pi:toolRun?.isPiReader?.(event.toolName), name:event.toolName, id:event.toolCallId, arguments:event.args, serviceLimit:toolRun?.callLimit, helium});
      activity('正在调用工具');
    }
    if (event.type === 'tool_execution_end') activity(event.isError ? '工具调用失败' : '工具调用完成');
    if (event.type === 'message_end') {
      const { message } = event;
      if (message.role === 'assistant') {
        if (toolRun) toolRun.accept(message, turns.canContinue);
        else if (message.stopReason === 'toolUse' || message.content.some(part => part.type === 'toolCall')) {
          throw new Error('INCOMPLETE');
        }
      }
      // Pi converts thrown reader errors to tool messages. Never forward diagnostics.
      if (message.role === 'toolResult') {
        if (message.isError) {
          endTool?.(message.toolCallId,'failed');
          throw new Error('INCOMPLETE');
        }
        if (message.details instanceof ReaderStop) throw message.details;
        const proof = toolRun.observe(message);
        if (ink) {
          const text = message.content[0].text;
          const reason = ink.stage(message.toolCallId, message.toolName, text, proof);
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
