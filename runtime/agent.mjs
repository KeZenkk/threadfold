import { runAgentLoop } from '@earendil-works/pi-agent-core';
import { pendingTurn, project } from './context.mjs';
import { offlineProvider } from './provider.mjs';
import { chatProvider } from './chat-provider.mjs';
import { isText } from './history.mjs';
import { createRequestMeter } from './request-meter.mjs';
import { bindReaders, createToolRun } from './run-tools.mjs';

// The desktop still injects no profile. No environment-driven fallback.
export async function respond(input) {
  input.signal.throwIfAborted();
  const projection = project(input.history, input.runId);
  return run(input, projection, offlineProvider(projection.prompt));
}

export function createResponder(profile, prompt, onReport, readers = []) {
  const tools = bindReaders(readers, profile);
  const measure = typeof onReport === 'function' ? createRequestMeter(onReport) : null;
  const provider = chatProvider(profile);
  return async input => {
    input.signal.throwIfAborted();
    if (prompt?.signal?.aborted) throw new Error('FORBIDDEN');
    const signal = prompt?.signal ? AbortSignal.any([input.signal, prompt.signal]) : input.signal;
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
    let transport, meter, toolRun;
    let outcome = 'failed';
    try {
      const snapshot = await prompt?.snapshot(input.signal, pendingTurn(input.history, input.runId).user, activity);
      if (signal.aborted) throw new Error(input.signal.aborted ? 'ABORTED' : 'FORBIDDEN');
      const projection = project(input.history, input.runId, profile.config, snapshot, tools);
      meter = measure?.(input.meterScope, input.runId, projection.cuts);
      toolRun = tools.length ? createToolRun(tools) : null;
      transport = provider.transport(signal, meter, toolRun);
      const text = await run({ signal, activity, delta: input.delta }, projection, { model: provider.model, stream: transport.stream }, toolRun);
      outcome = 'completed';
      return text;
    } catch (error) {
      if (input.signal.aborted) throw new Error('ABORTED');
      if (prompt?.signal?.aborted) throw new Error('FORBIDDEN');
      if (!transport) throw error;
      throw new Error(transport.failure() ?? (error?.message === 'OUTPUT_LIMIT' ? 'OUTPUT_LIMIT' : 'INCOMPLETE'));
    } finally {
      signal.removeEventListener('abort', clear);
      clear();
      toolRun?.clear();
      meter?.finish(signal.aborted ? 'aborted' : outcome);
    }
  };
}

async function run({ signal, delta, activity }, { messages, prompt }, { model, stream }, toolRun) {
  const result = await runAgentLoop([prompt], { messages, tools: toolRun?.tools ?? [] }, {
    model, convertToLlm: items => items, toolExecution: 'sequential',
  }, event => {
    if (event.type === 'tool_execution_start') activity('正在调用工具');
    if (event.type === 'tool_execution_end') activity(event.isError ? '工具调用失败' : '工具调用完成');
    if (event.type === 'message_end') {
      const { message } = event;
      if (message.role === 'assistant') {
        if (toolRun) toolRun.accept(message);
        else if (message.content.some(part => part.type === 'toolCall')) throw new Error('INCOMPLETE');
      }
      // Pi converts thrown reader errors to tool messages. Never forward diagnostics.
      if (message.role === 'toolResult' && message.isError) throw new Error('INCOMPLETE');
    }
    const part = event.assistantMessageEvent;
    if (event.type === 'message_update' && part?.type === 'text_delta' && !signal.aborted) delta(part.delta);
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
  if (!isText(text)) throw new Error('INCOMPLETE');
  return text;
}
