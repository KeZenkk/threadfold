import {readUsage} from './request-meter.mjs';
import { wireEstimate, wireBreakdown } from './context.mjs';
import { createModels, createProvider } from '@earendil-works/pi-ai';
import * as completions from '@earendil-works/pi-ai/api/openai-completions';

import { encodeRequest, openRequest } from './request-adapter.mjs';
import { modelEndpoint, profileRevocation } from './model-profile.mjs';
import * as responses from '@earendil-works/pi-ai/api/openai-responses';
import { responseEvents } from './responses.mjs';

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
  const reasoningEffort = profile.desktop ? profile.desktopEffort :
    Object.hasOwn(profile.config, 'reasoningEffort') ? profile.config.reasoningEffort : undefined;
  const models = createModels();
  models.setProvider(createProvider({ id: providerId, api: profile.responses ? responses : completions, auth, models: [{
    id: modelId, name: modelId, provider: providerId, api: profile.responses ? 'openai-responses' : 'openai-completions', baseUrl,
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
  function transport(signal, meter, toolRun, projection, activity, pressure, arrived, displaySummary) {
    // A transport belongs to one bound Run and authorization signal. A tool
    // batch, correction and explicit request can buy only ONE next POST.
    // Desktop ends on model completion or cancellation, not a fixed hop count.
    // Explicit service grants still take precedence over the desktop default.
    let remaining = toolRun?.hopLimit ?? (profile.desktop ? Infinity : 9);
    let permit = { reason: 'initial' };
    const turns = {
      get canContinue() { return remaining > 0; },
      get shouldWrapUp() { return profile.desktop === true && remaining <= 1; },
      async finish({ message, toolResults }, inbox) {
        if (signal.aborted || !remaining || !['stop', 'toolUse'].includes(message.stopReason)) return;
        const batch = await inbox?.take();
        signal.throwIfAborted();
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
    let failure, upstream;
    async function post(url, init) {
      if (projection?.failure) throw new Error(projection.failure);
      if (!permit || init?.method !== 'POST' || String(url) !== (profile.nativeApi ? profile.config.baseUrl + '/chat/completions' : modelEndpoint(profile)) ||
          typeof init.body !== 'string') throw new Error('FORBIDDEN');
      const limit = contextWindow - (toolRun ? 64 : 0);
      const wire=encodeRequest(profile,init.body);
      let body=wire.body;
      try {
        if (projection?.dropOptional) body = projection.dropOptional(body, limit);
        if ((toolRun?.verifyEvidence || profile.claimRequest) && projection?.trimHistory) body = projection.trimHistory(body,limit);
        if (projection?.attachInk) body = projection.attachInk(body, limit);
        if(toolRun?.projectLeaves)body=toolRun.projectLeaves(body,limit,projection.cuts);
      } catch { failure = 'INVALID_PREFIX'; throw new Error(failure); }
      // Bound evidence and experience requests after tool expansion. Never
      // truncate the newest receipt, a signature or the user's question.
      const enforce=toolRun?.verifyEvidence || profile.claimRequest;
      const estimated = (enforce || toolRun?.observeBudget) ? wireEstimate(body) : undefined;
      toolRun?.observeBudget?.(estimated);
      if (enforce && estimated > limit) { failure = 'CONTEXT_LIMIT'; throw Error(failure); }
      const { batch, reason } = permit;
      permit = undefined;
      remaining--;
      const nativeStats = profile.desktop && profile.nativeApi && meter ? {} : undefined;
      return openRequest({profile,signal,flowWire:toolRun?.flowWire,sdkSignal:init.signal,wire:{...wire,body},reason,activity,nativeStats,
        onFailure(code,report){if(!failure) {failure=code;upstream=report;}},
        async preflight(){
          if(!toolRun?.verifyService) return;
          try { await toolRun.verifyService(); }
          catch(error) {
            failure=['STALE_EVIDENCE','SERVICE_TIMEOUT','SERVICE_PROTOCOL'].includes(error.message)?error.message:'SERVICE_UNAVAILABLE';
            throw error;
          }
        },
        beforeSend(attempt){
          try {
            toolRun?.verifyEvidence?.();
            projection?.checkInk?.();
          } catch (error) {
            if (error.message === 'STALE_EVIDENCE') failure='STALE_EVIDENCE';
            throw error;
          }
          if (attempt === 1) {
            if (pressure) {
              const total = estimated ?? wireEstimate(body);
              pressure.sent(total, remaining, wireBreakdown(body, total));
            }
            const api = profile.desktop ? profile.nativeApi ?? (profile.responses ? 'responses' : 'chat') : undefined;
            meter?.request(body, toolRun?.foldedGroups, estimated, api, nativeStats);
            batch?.dispatched();
          } else meter?.retry();
        },
        delivered(){
          batch?.delivered();
          if (reason === 'initial') return arrived?.();
        },
      });
    }
    function stream(_model, context) {
      // Pi keeps the last finish_reason. Validate each hop before Pi consumes
      // the delta, allowing repeated empty markers and trailing usage frames.
      let finish;
      const observe = usage => {
        const sample=readUsage(usage);
        toolRun?.observeBudget?.(undefined,sample);
        pressure?.usage(sample);
        meter?.event({usage});
      };
      const receive = profile.responses && responseEvents(toolRun?.captureResponse,observe,code=>{
        failure ??= code;
        throw Error(code);
      }, displaySummary);
      return models.stream(model, context, {
        fetch: post, signal, maxRetries: 0, cacheRetention: 'none',
        onPayload(payload) {
          toolRun?.restore(payload);
          if(profile.responses){
            const {top_p,max_tokens}=profile.nativeParams ?? {};
            if(top_p!==undefined) payload.top_p=top_p;
            if(max_tokens!==undefined) payload.max_output_tokens=max_tokens;
            if(reasoningEffort!==undefined) {
              payload.reasoning={effort:reasoningEffort};
              // Request the public summary only for standard, explicitly selected desktop efforts.
              if (profile.desktop && /^(minimal|low|medium|high|xhigh)$/.test(reasoningEffort)) payload.reasoning.summary='auto';
            }
            return;
          }
          if (profile.nativeParams) {
            for (const [key,value] of Object.entries(profile.nativeParams)) if (value!==undefined) payload[key]=value;
            if (temperature!==undefined) payload.temperature=temperature;
          }
          if (reasoningEffort !== undefined) payload.reasoning_effort = reasoningEffort;
        },
        onProviderStreamEvent(chunk) {
          if(receive) return receive(chunk);
          if (chunk?.error || chunk?.vcp_incomplete === true ||
              (typeof chunk?.id === 'string' && gatewayErrorId.test(chunk.id))) {
            failure = 'GATEWAY_ERROR';
            throw new Error(failure);
          }
          const choice = chunk?.choices?.[0];
          const reason = choice?.finish_reason;
          if (reason === 'length') failure = 'OUTPUT_LIMIT';
          const conflict = finish != null && ((reason != null && reason !== finish) || hasOutput(choice?.delta));
          const unknown = reason != null && !['stop', 'length', 'tool_calls'].includes(reason);
          const delta=choice?.delta;
          const invalidChoice=choice && ((choice.index??0)!==0 || choice.message!=null ||
            (delta!=null && (typeof delta!=='object' || Array.isArray(delta))) ||
            (delta?.role!=null && delta.role!=='assistant') ||
            (delta?.content!=null && typeof delta.content!=='string') ||
            delta?.function_call!=null || delta?.refusal!=null ||
            (delta?.tool_calls!=null && !Array.isArray(delta.tool_calls)));
          if (!Array.isArray(chunk?.choices) || chunk.choices.length > 1 || invalidChoice || conflict || unknown) {
            failure ??= 'INVALID_STREAM';
            throw new Error(failure);
          }
          finish ??= reason;
          toolRun?.capture(chunk);
          if(chunk.usage!=null) observe(chunk.usage);
        },
        temperature,
      });
    }
    return { stream, turns, get upstream(){return upstream;}, failure: () => profileRevocation(profile)?.aborted ? 'FORBIDDEN' : failure };
  }
  return { model, transport };
}
