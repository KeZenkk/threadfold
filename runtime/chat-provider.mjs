import { createModels, createProvider } from '@earendil-works/pi-ai';
import * as completions from '@earendil-works/pi-ai/api/openai-completions';

const providerId = 'threadfold-chat';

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
    maxTokens: contextWindow,
    // Pi requires catalog prices. No price is known; never publish SDK cost.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsFinishReason: true, supportsUsageInStreaming: true,
      supportsStore: false, supportsDeveloperRole: false },
  }] }));
  const model = models.getModel(providerId, modelId);
  if (!model) throw new Error('INVALID_PROFILE');

  // One transport closure per run: the same profile may serve concurrent topics.
  function transport(signal, meter, toolRun, projection) {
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
      const size = body => {
        if (!body.includes('image_url')) return Buffer.byteLength(body);
        const payload = JSON.parse(body);
        let images = 0;
        for (const row of payload.messages) {
          if (row.role !== 'user' || !Array.isArray(row.content)) continue;
          for (const part of row.content) {
            if (part.type !== 'image_url' || !part.image_url?.url?.startsWith('data:image/')) continue;
            part.image_url.url = '';
            images++;
          }
        }
        return Buffer.byteLength(JSON.stringify(payload)) + images * 1600;
      };
      let body = init.body;
      if (size(body) > limit) {
        if (projection?.dropOptional) {
          try { body = projection.dropOptional(body); }
          catch { failure = 'INVALID_PREFIX'; throw new Error(failure); }
        }
        if (body === init.body || size(body) > limit) {
          failure = 'CONTEXT_LIMIT';
          throw new Error(failure);
        }
      }
      if (projection?.attachInk) {
        try { body = projection.attachInk(body, limit); }
        catch { failure = 'INVALID_PREFIX'; throw new Error(failure); }
      }
      const { batch } = permit;
      permit = undefined;
      remaining--;
      const bound = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
      bound.throwIfAborted();
      let authorization;
      try { authorization = profile.authorize(String(url)); }
      catch { failure = 'FORBIDDEN'; throw new Error(failure); }
      meter?.request(body, toolRun?.foldedGroups);
      batch?.dispatched();
      const res = await fetch(url, {
        method: 'POST', signal: bound, redirect: 'manual', credentials: 'omit', body,
        headers: { authorization, 'content-type': 'application/json', accept: 'text/event-stream' },
      });
      if (res.status !== 200 || !res.body || !/^text\/event-stream(?:\s*;|$)/i.test(res.headers.get('content-type') ?? '')) {
        failure = res.status === 200 ? 'INVALID_STREAM' : `HTTP_${res.status}`;
        await res.body?.cancel().catch(() => {});
        throw new Error(failure);
      }
      if (!bound.aborted) batch?.delivered();
      return new Response(res.body, { headers: { 'content-type': 'text/event-stream' } });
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
    return { stream, turns, failure: () => failure };
  }
  return { model, transport };
}
