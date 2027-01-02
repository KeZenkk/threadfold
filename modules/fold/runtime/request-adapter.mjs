import {Agent} from 'undici';
import {decision, rejectionKind, maxRetries} from './upstream.mjs';
import { nativeBody, nativeHeaders, nativeResponse } from './vendor-wire.mjs';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {modelEndpoint,profileRevocation} from './model-profile.mjs';
import {encodeResponses,responsesJSON} from './responses.mjs';

export const HELIUM_LIMITS=Object.freeze({maxRequests:12,maxInput:32768,maxOutput:8192});
const pool=new Agent({connectTimeout:20000});
const dispatcher={dispatch(options,handler){
  return pool.dispatch({...options,headersTimeout:0,bodyTimeout:0},handler);
}};
const defaults=Object.freeze({json:false,interrupt:false,headersMs:120000,idleMs:90000,totalMs:600000,maxBytes:8*1024*1024});
export function requestPolicy(value={}) {
  const reject=()=>{throw Error('FOLD_MODEL_DENIED');};
  if(!value || Object.getPrototypeOf(value)!==Object.prototype) reject();
  for(const [k,v] of Object.entries(value)) {
    if(!Object.hasOwn(defaults,k)) reject();
    if(typeof defaults[k]==='boolean') { if(typeof v!=='boolean') reject(); }
    else if(!Number.isSafeInteger(v) || v<25 || v>(k==='maxBytes'?32*1024*1024:3600000)) reject();
  }
  return Object.freeze({...defaults,...value});
}

// Encoding precedes projection and metering. No control identifier unless the
// service explicitly understands the VChat interrupt contract.
export function encodeRequest(profile,text) {
  const policy=profile.transport ?? defaults;
  const stream=policy.stream!==false;
  const body=JSON.parse(text);
  if(body.model!==profile.config.modelId || (!profile.responses && !Array.isArray(body.messages)) ||
     (!stream && policy.json!==true) || Object.hasOwn(body,'requestId')) throw Error('FORBIDDEN');
  if(profile.responses) {
    if(policy.interrupt)throw Error('FORBIDDEN');
    return encodeResponses(body,stream);
  }
  if(!stream) {body.stream=false;delete body.stream_options;}
  else if(body.stream!==true) throw Error('INVALID_STREAM');
  if (profile.helium) {
    if (policy.interrupt || !Number.isSafeInteger(body.max_tokens) || body.max_tokens<1 || body.max_tokens>HELIUM_LIMITS.maxOutput ||
        body.max_tokens!==profile.nativeParams?.max_tokens ||
        !Array.isArray(body.tools) || body.tools.length!==3 ||
        body.tools.map(t=>t?.function?.name).sort().join(' ')!=='calculator current_time sample_lookup') throw Error('FORBIDDEN');
    // Keep message-local Google signatures; never forward VChat-only options.
    const permitted=['model','messages','stream','max_tokens','temperature','top_p','tools'];
    const chat=Object.fromEntries(permitted.filter(k=>Object.hasOwn(body,k)).map(k=>[k,body[k]]));
    if (stream) chat.stream_options={include_usage:true};
    return {stream,body:JSON.stringify(chat)};
  }
  if (profile.desktop) {
    if (policy.interrupt) throw Error('FORBIDDEN');
    const permitted=['model','messages','stream','max_tokens','temperature','top_p','tools'];
    if (profile.desktopEffort !== undefined) permitted.push('reasoning_effort');
    const chat=Object.fromEntries(permitted.filter(k=>Object.hasOwn(body,k)).map(k=>[k,body[k]]));
    if (stream) chat.stream_options={include_usage:true};
    return {stream,body:JSON.stringify(chat)};
  }
  const requestId=policy.interrupt===true ? randomUUID() : undefined;
  if(requestId) body.requestId=requestId;
  return {stream,requestId,body:JSON.stringify(body)};
}

// The SDK consumes SSE. A complete validated JSON choice becomes one local
// delta; only Pi decides whether to execute its tool batch or finish the run.
function completion(bytes,fail) {
  let p;
  try {p=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch {fail('INVALID_RESPONSE');}
  const c=p?.choices?.[0],m=c?.message;
  if(!Array.isArray(p?.choices) || p.choices.length!==1 || p.error || (c?.index??0)!==0 ||
     !['stop','length','tool_calls'].includes(c?.finish_reason) || m?.role!=='assistant' ||
     (m.content!=null && typeof m.content!=='string') || m.function_call!=null || m.refusal!=null) fail('INVALID_RESPONSE');
  const calls=m.tool_calls ?? [];
  if(!Array.isArray(calls) || (calls.length>0)!==(c.finish_reason==='tool_calls')) fail('INVALID_RESPONSE');
  const ids=new Set();
  if(calls.length) m.tool_calls=calls.map((call,index)=>{
    if(call?.type!=='function' || typeof call.id!=='string' || !call.id || ids.has(call.id) ||
       typeof call.function?.name!=='string' || !call.function.name || typeof call.function.arguments!=='string') fail('INVALID_RESPONSE');
    ids.add(call.id);
    return {...call,index};
  });
  p.choices=[{index:0,delta:m,finish_reason:c.finish_reason}];
  return Buffer.from('data: '+JSON.stringify(p)+'\n\ndata: [DONE]\n\n');
}

function retryDelay(headers) {
  if(headers.get('x-should-retry')==='false') return null;
  const raw=headers.get('retry-after');
  if(raw===null) return 750;
  const ms=/^\d+$/.test(raw)?Number(raw)*1000:
    /^[A-Z][a-z]{2}, .+ GMT$/.test(raw)?Date.parse(raw)-Date.now():NaN;
  return Number.isFinite(ms) && ms<=10000 ? Math.max(250,ms) : null;
}

// Revalidate after cancellation. Never use a replacement endpoint, follow
// redirects, or forward conversation data to the control plane.
async function notifyStop(profile,requestId) {
  const revoked=profileRevocation(profile);
  const signal=AbortSignal.any([AbortSignal.timeout(5000),revoked].filter(Boolean));
  await profile.checkSelection();
  signal.throwIfAborted();
  const {baseUrl}=profile.config;
  const control=baseUrl+'/interrupt';
  const authorization=profile.authorize(control);
  const r=await fetch(control,{method:'POST',redirect:'manual',credentials:'omit',dispatcher,signal,
    headers:{authorization,'content-type':'application/json'},body:JSON.stringify({requestId})});
  await r.body?.cancel();
  if(!r.ok) throw Error('INTERRUPT_REJECTED');
}

// Return the SDK response immediately. One stream owns the complete upstream
// lifetime, including the body, any retry backoff, and downstream cancellation.
export function openRequest({profile,signal,flowWire,sdkSignal,wire,reason,activity,preflight,beforeSend,delivered,onFailure,nativeStats}) {
  const policy=profile.transport ?? defaults;
  const {stream,body,requestId}=wire;
  const local=new AbortController(),revoked=profileRevocation(profile);
  const bound=AbortSignal.any([signal,sdkSignal,revoked,local.signal].filter(Boolean));
  const url=modelEndpoint(profile);
  const outbound = profile.nativeApi ? nativeBody(profile, JSON.parse(body), nativeStats) : body;
  let active=false,total,phase,reader,size=0,closed=false,started=false;
  const fail=code=>{onFailure(code);throw Error(code);};
  function timeout() {
    if(!closed && !bound.aborted) {onFailure('TIMEOUT');local.abort('timeout');}
  }
  function arm(ms) {clearTimeout(phase);phase=setTimeout(timeout,ms);}
  function finish() {
    closed=true;active=false;
    clearTimeout(total);clearTimeout(phase);
    bound.removeEventListener('abort',abort);
  }
  let sink;
  function abort() {
    if(closed) return;
    const notify=active && requestId && !revoked?.aborted &&
      (signal.aborted || local.signal.reason==='timeout');
    finish();
    sink.error(Error('ABORTED'));
    if(notify) void notifyStop(profile,requestId).catch(()=>{
      // Best effort, with a disconnected data stream as the primary stop.
      // Do not log addresses, credentials, or fail a different generation.
      activity?.('远端中断未确认');
    });
  }
  async function open() {
    const until=performance.now()+policy.totalMs;
    total=setTimeout(timeout,policy.totalMs);
    let ticket, startedAt;
    for(let attempt=1;;attempt++) {
      arm(policy.headersMs);
      activity?.('等待模型回复');
      bound.throwIfAborted();
      let authorization;
      await preflight?.();
      bound.throwIfAborted();
      try {
        await profile.checkSelection?.();
        bound.throwIfAborted();
        authorization=profile.authorize(url);
        if (profile.helium) authorization=profile.claimRequest(url);
        else profile.claimRequest?.(url);
      } catch {if(bound.aborted) bound.throwIfAborted();fail('FORBIDDEN');}
      beforeSend(attempt);
      bound.throwIfAborted();
      active=true;
      startedAt=performance.now();
      if (ticket) activity?.('正在重试 '+(attempt-1)+'/'+maxRetries,{type:'dispatch',ticket});
      const r=await fetch(url,{method:'POST',signal:bound,dispatcher,redirect:'manual',credentials:'omit',body:outbound,
        headers:{...nativeHeaders(profile.nativeApi,authorization),'content-type':'application/json',accept:stream?'text/event-stream':'application/json'}});
      clearTimeout(phase);
      const elapsed=Math.round(performance.now()-startedAt);
      if(ticket) activity?.('等待模型回复',{type:'result',ticket,status:r.status,elapsed});
      const type=stream?/^text\/event-stream(?:\s*;|$)/i:/^application\/json(?:\s*;|$)/i;
      // A successful HTTP response starts a new desktop reply even if parsing later fails.
      if (profile.desktop && r.ok) {
        bound.throwIfAborted();
        try { await delivered(); }
        catch (error) { await r.body?.cancel().catch(()=>{}); throw error; }
        bound.throwIfAborted();
      }
      if(r.status===200 && r.body && type.test(r.headers.get('content-type')??'') && r.headers.get('x-vcp-tool-loop-handoff')!=='1') {
        bound.throwIfAborted();
        if (!profile.desktop) delivered();
        if(ticket) activity?.('等待模型回复',{type:'accepted',ticket});
        reader=(profile.nativeApi ? nativeResponse(r.body, profile.nativeApi, stream, policy.maxBytes, onFailure, nativeStats) : r.body).getReader();
        return;
      }
      active=false;
      // Retry the frozen POST, never re-enter Pi or dispatch the tools again.
      if(profile.desktop && policy.retryTransient && r.status>=400 && r.status<=599){
        const kind=await rejectionKind(r,bound);
        bound.throwIfAborted();
        let {wait,report}=decision(r,kind,attempt-1,until-performance.now());
        if(!report && [502,503,504].includes(r.status) && flowWire?.retry?.()>=5){
          report={status:r.status,kind,retries:attempt-1,end:'limit'};flowWire.failure('FUSED');
        }
        if(report){
          const code='HTTP_'+r.status;
          flowWire?.failure?.(report.end==='terminal'||report.end==='stop' ? ([401,403,429].includes(r.status)?code:'TERMINAL') : r.status===429?code:'RETRY_LIMIT');
          onFailure(code,report);throw Error(code);
        }
        const due=performance.now()+wait;
        const manual=!r.headers.has('retry-after')&&!r.headers.has('retry-after-ms');
        ticket=randomUUID();
        const wake=new AbortController();
        const sleepSignal=AbortSignal.any([bound,wake.signal]);
        const retry={type:'wait',ticket,attempt,status:r.status,elapsed,wait,kind,until:Date.now()+wait,manual,
          wake:()=>{if(!manual||sleepSignal.aborted||performance.now()>=due)return false;wake.abort();return true;}};
        for(let left=wait;left>0;left=due-performance.now()){
          activity?.('HTTP '+r.status+' · '+Math.ceil(left/1000)+' 秒后重试 '+attempt+'/'+maxRetries,retry);
          try{await delay(Math.min(1000,Math.ceil(left)),undefined,{signal:sleepSignal});}
          catch(error){bound.throwIfAborted();if(!wake.signal.aborted)throw error;break;}
        }
        activity?.('准备重新请求',{type:'ready',ticket,waited:Math.round(performance.now()-(due-wait))});
        continue;
      }
      const retryable = reason === 'initial' || (profile.desktop === true && reason === 'tools');
      const wait = retryable && attempt === 1 && r.status === 503 ? retryDelay(r.headers) : null;
      await r.body?.cancel();
      if(wait!==null && flowWire?.retry?.()>=5){flowWire.failure('FUSED');fail('HTTP_503')}
      if(wait===null) fail(r.status!==200?'HTTP_'+r.status:stream?'INVALID_STREAM':'INVALID_RESPONSE');
      activity?.('服务暂不可用，准备重试');
      await delay(wait,undefined,{signal:bound});
    }
  }
  return new Response(new ReadableStream({
    start(controller){sink=controller;bound.addEventListener('abort',abort,{once:true});if(bound.aborted) abort();},
    async pull(controller) {
      try {
        if(!started){started=true;await open();}
        const chunks=[];
        for(;;){
          arm(policy.idleMs);
          const part=await reader.read();
          clearTimeout(phase);
          bound.throwIfAborted();
          if(part.done){
            if(!stream && !profile.nativeApi) controller.enqueue((profile.responses ? responsesJSON : completion)(Buffer.concat(chunks,size),fail));
            finish();controller.close();return;
          }
          size+=part.value.byteLength;
          if(size>policy.maxBytes) fail('RESPONSE_LIMIT');
          if(stream || profile.nativeApi){controller.enqueue(part.value);return;}
          chunks.push(part.value);
        }
      } catch {
        if(closed) return;
        if(active&&!bound.aborted)flowWire?.failure?.('NETWORK');
        finish();local.abort();
        onFailure('INCOMPLETE');
        controller.error(Error('MODEL_EXCHANGE_FAILED'));
      }
    },
    cancel(){finish();local.abort();},
  }),{headers:{'content-type':'text/event-stream'}});
}
