import { createModels, createProvider } from '@earendil-works/pi-ai';
import * as completions from '@earendil-works/pi-ai/api/openai-completions';

import { Agent } from 'undici';
import { setTimeout as delay } from 'node:timers/promises';
import { profileRevocation } from './model-profile.mjs';

const providerId = 'threadfold-chat';
const pool = new Agent();
const chatDispatcher = {
  dispatch(options, handler) {
    return pool.dispatch({ ...options, headersTimeout: 0, bodyTimeout: 0 }, handler);
  },
};

// One short retry only. Never shorten a server-specified delay to fit our policy.
function retryDelay(headers) {
  if (headers.get('x-should-retry') === 'false') return null;
  const raw = headers.get('retry-after');
  if (raw === null) return 750;
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 :
    /^[A-Z][a-z]{2}, .+ GMT$/.test(raw) ? Date.parse(raw) - Date.now() : NaN;
  return Number.isFinite(ms) && ms <= 10000 ? Math.max(250, ms) : null;
}

// The SDK times fetch until it returns a Response, even for streaming.
// Hand off a local SSE stream immediately. Its first pull owns the real HTTP
// exchange; no upstream bytes are exposed until status and type are checked.
function deferredStream(open) {
  const cancel = new AbortController();
  let reader;
  return new Response(new ReadableStream({
    async pull(controller) {
      reader ??= (await open(cancel.signal)).getReader();
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      cancel.abort();
      return reader?.cancel().catch(() => {});
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

// VCP may encode an upstream failure as HTTP 200 + a normal-looking stop.
const gatewayErrorId = /^chatcmpl-VCP-(?:error|upstream-error|stream-error|tool-upstream-error|context-budget|empty|stall)-\d+$/;

// The SDK requires authentication before invoking fetch. Never give it the real
// credential (or forward ambient SDK headers such as OpenAI-Organization).
const auth = { apiKey: {
  name: 'Bound transport', resolve: async () => ({ auth: { apiKey: 'transport-only' } }),
} };

function hasOutput(delta) {
  return Object.values(delta ?? {}).some(value =>
    value != null && value !== '' && (!Array.isArray(value) || value.length > 0));
}

export function chatProvider(profile) {
  const { baseUrl, modelId, contextWindow, temperature } = profile.config;
  const reasoningEffort = Object.hasOwn(profile.config, 'reasoningEffort') ? profile.config.reasoningEffort : undefined;
  const models = createModels();
  models.setProvider(createProvider({ id: providerId, api: completions, auth, models: [{
    id: modelId, name: modelId, provider: providerId, api: 'openai-completions', baseUrl,
    input: ['text', 'image'], reasoning: false, contextWindow,
    // Pi catalog metadata only. Never pass maxTokens as a stream option.
    maxTokens: 128_000,
    // Pi requires catalog prices. No price is known; never publish SDK cost.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsFinishReason: true, supportsUsageInStreaming: true,
      supportsStore: false, supportsDeveloperRole: false },
  }] }));
  const model = models.getModel(providerId, modelId);
  if (!model) throw new Error('INVALID_PROFILE');

  // One transport closure per run: the same profile may serve concurrent topics.
  function transport(signal, meter, toolRun, projection, activity) {
    // A transport belongs to one bound Run and authorization signal. A tool
    // batch, correction and explicit request can buy only ONE next POST.
    let remaining = 9;
    let permit = { reason: 'initial' };
    const turns = {
      get canContinue() { return remaining > 0; },
      finish({ message, toolResults }, inbox) {
        if (signal.aborted || !remaining || !['stop', 'toolUse'].includes(message.stopReason)) return;
        const batch = inbox?.take();
        if (!toolResults.length && !batch) return;
        const reason = toolResults.length ? 'tools' : batch.messages.length ? 'steering' : 'continue';
        permit = { reason, batch };
        return { action: 'continue' };
      },
      steering() {
        const batch = permit?.batch;
        if (!batch || signal.aborted) return [];
        const messages = batch.messages;
        batch.messages = [];
        return messages;
      },
    };
    let failure;
    async function post(url, init) {
      if (projection?.failure) throw new Error(projection.failure);
      if (!permit || init?.method !== 'POST' || String(url) !== `${baseUrl}/chat/completions` ||
          typeof init.body !== 'string') throw new Error('FORBIDDEN');
      const limit = contextWindow - (toolRun ? 64 : 0);
      let body = init.body;
      try {
        if (projection?.dropOptional) body = projection.dropOptional(body, limit);
        if (projection?.attachInk) body = projection.attachInk(body, limit);
      } catch { failure = 'INVALID_PREFIX'; throw new Error(failure); }
      const { batch, reason } = permit;
      permit = undefined;
      remaining--;
      const revoked = profileRevocation(profile);
      return deferredStream(async cancel => {
        const bound = AbortSignal.any([signal, init.signal, revoked, cancel].filter(Boolean));
        for (let attempt = 1; ; attempt++) {
          if (revoked?.aborted) { failure = 'FORBIDDEN'; throw new Error(failure); }
          bound.throwIfAborted();
          activity?.('等待模型回复');
          bound.throwIfAborted();
          let authorization;
          try { authorization = profile.authorize(String(url)); }
          catch { failure = 'FORBIDDEN'; throw new Error(failure); }
          if (attempt === 1) {
            meter?.request(body, toolRun?.foldedGroups);
            batch?.dispatched();
          } else meter?.retry();
          const res = await fetch(url, {
            method: 'POST', signal: bound, dispatcher: chatDispatcher, redirect: 'manual', credentials: 'omit', body,
            headers: { authorization, 'content-type': 'application/json', accept: 'text/event-stream' },
          });
          if (res.status === 200 && res.body && /^text\/event-stream(?:\s*;|$)/i.test(res.headers.get('content-type') ?? '')) {
            if (!bound.aborted) batch?.delivered();
            return res.body;
          }
          const wait = reason === 'initial' && attempt === 1 && res.status === 503 ? retryDelay(res.headers) : null;
          await res.body?.cancel().catch(() => {});
          if (wait === null) {
            failure = res.status === 200 ? 'INVALID_STREAM' : 'HTTP_' + res.status;
            throw new Error(failure);
          }
          activity?.('服务暂不可用，准备重试');
          await delay(wait, undefined, { signal: bound });
        }
      });
    }
    function stream(_model, context) {
      // Pi keeps the last finish_reason. Validate each hop before Pi consumes
      // the delta, allowing repeated empty markers and trailing usage frames.
      let finish;
      return models.stream(model, context, {
        fetch: post, signal, maxRetries: 0, cacheRetention: 'none',
        onPayload(payload) {
          toolRun?.restore(payload);
          if (reasoningEffort !== undefined) payload.reasoning_effort = reasoningEffort;
        },
        onProviderStreamEvent(chunk) {
          if (chunk?.vcp_incomplete === true ||
              (typeof chunk?.id === 'string' && gatewayErrorId.test(chunk.id))) {
            failure = 'GATEWAY_ERROR';
            throw new Error(failure);
          }
          const choice = chunk?.choices?.[0];
          const reason = choice?.finish_reason;
          if (reason === 'length') failure = 'OUTPUT_LIMIT';
          const conflict = finish != null && ((reason != null && reason !== finish) || hasOutput(choice?.delta));
          const unknown = reason != null && !['stop', 'length', 'tool_calls'].includes(reason);
          if (chunk?.choices?.length > 1 || conflict || unknown) {
            failure ??= 'INVALID_STREAM';
            throw new Error(failure);
          }
          finish ??= reason;
          toolRun?.capture(chunk);
          meter?.event(chunk);
        },
        temperature,
      });
    }
    return { stream, turns, failure: () => profileRevocation(profile)?.aborted ? 'FORBIDDEN' : failure };
  }
  return { model, transport };
}
