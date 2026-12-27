import { runAgentLoop } from '@earendil-works/pi-agent-core';
import { pendingTurn, project } from './context.mjs';
import { offlineProvider } from './provider.mjs';
import { chatProvider } from './chat-provider.mjs';
import { isText } from './history.mjs';
import { createRequestMeter } from './request-meter.mjs';

// The desktop still injects no profile. No environment-driven fallback.
export async function respond(input) {
  input.signal.throwIfAborted();
  const projection = project(input.history, input.runId);
  return run(input, projection, offlineProvider(projection.prompt));
}

export function createResponder(profile, prompt, onReport) {
  const measure = typeof onReport === 'function' ? createRequestMeter(onReport) : null;
  const provider = chatProvider(profile);
  return async input => {
    input.signal.throwIfAborted();
    if (prompt) pendingTurn(input.history, input.runId);
    const snapshot = await prompt?.snapshot(input.signal);
    const signal = prompt?.signal ? AbortSignal.any([input.signal, prompt.signal]) : input.signal;
    if (signal.aborted) throw new Error(input.signal.aborted ? 'ABORTED' : 'FORBIDDEN');
    const projection = project(input.history, input.runId, profile.config, snapshot);
    const meter = measure?.(input.meterScope, input.runId);
    const transport = provider.transport(signal, meter);
    let outcome = 'failed';
    try {
      const text = await run({ ...input, signal }, projection, { model: provider.model, stream: transport.stream });
      outcome = 'completed';
      return text;
    } catch {
      if (input.signal.aborted) throw new Error('ABORTED');
      if (prompt?.signal?.aborted) throw new Error('FORBIDDEN');
      throw new Error(transport.failure() ?? 'INCOMPLETE');
    } finally {
      meter?.finish(signal.aborted ? 'aborted' : outcome);
    }
  };
}

async function run({ signal, delta }, { messages, prompt }, { model, stream }) {
  const result = await runAgentLoop([prompt], { messages, tools: [] }, {
    model, convertToLlm: items => items,
  }, event => {
    const part = event.assistantMessageEvent;
    if (event.type === 'message_update' && part?.type === 'text_delta') delta(part.delta);
  }, signal, stream);
  signal.throwIfAborted();
  const final = result.at(-1);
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
