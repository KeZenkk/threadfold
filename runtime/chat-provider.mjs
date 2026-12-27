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
  function transport(signal, meter, toolRun) {
    let sent = 0;
    let failure;
    async function post(url, init) {
      if (sent >= (toolRun?.allowedPosts() ?? 1) || init?.method !== 'POST' || String(url) !== `${baseUrl}/chat/completions` ||
          typeof init.body !== 'string') throw new Error('FORBIDDEN');
      if (toolRun) {
        const textOnlyBody = init.body.replace(/data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+/g, 'IMAGE_ASSET');
        if (Buffer.byteLength(textOnlyBody) > contextWindow - 64) {
          failure = 'CONTEXT_LIMIT';
          throw new Error(failure);
        }
      }
      sent++;
      const bound = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
      bound.throwIfAborted();
      let authorization;
      try { authorization = profile.authorize(String(url)); }
      catch { failure = 'FORBIDDEN'; throw new Error(failure); }
      meter?.request(init.body);
      const res = await fetch(url, {
        method: 'POST', signal: bound, redirect: 'manual', credentials: 'omit', body: init.body,
        headers: { authorization, 'content-type': 'application/json', accept: 'text/event-stream' },
      });
      if (res.status !== 200 || !res.body || !/^text\/event-stream(?:\s*;|$)/i.test(res.headers.get('content-type') ?? '')) {
        failure = res.status === 200 ? 'INVALID_STREAM' : `HTTP_${res.status}`;
        await res.body?.cancel().catch(() => {});
        throw new Error(failure);
      }
      return new Response(res.body, { headers: { 'content-type': 'text/event-stream' } });
    }
    return {
      stream: (_model, context) => models.stream(model, context, {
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
          toolRun?.capture(chunk);
          meter?.event(chunk);
        },
        temperature,
      }),
      failure: () => failure,
    };
  }
  return { model, transport };
}
