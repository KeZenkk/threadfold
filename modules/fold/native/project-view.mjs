import { explain } from '../runtime/upstream.mjs';
import { randomUUID } from 'node:crypto';
import { topic } from './owner.mjs';
import {cardArguments,cardProgress} from '../runtime/tool-cards.mjs';

function question(t, identity) {
  const { id, name, timestamp, attachments=[], delivery } = identity(t);
  if (t.userRemoved || (t.background && delivery?.source?._metadata?.createdBy==='flow' && /^flow_[a-f0-9-]{36}$/.test(id) && name==='Flow' && t.user==='自动续接')) return null;
  return { id, role: 'user', ...delivery?.source, name, timestamp, content: t.user, attachments,
    ...(t.userUpdatedAt ? { updatedAt:t.userUpdatedAt } : {}) };
}
function nativeCall({ id, name, key, state, value, outcome, service, args, receipt, pi, diary }) {
  const input = receipt !== undefined ? args : pi ? '{}' : JSON.stringify(cardArguments({name,key,service,args}));
  return { id, type:'function', function:{ name, arguments:input }, foldStatus:state, ...(pi ? {foldPi:true} : {}),
    ...(receipt !== undefined ? {foldReceipt:null} : {}),
    ...(diary ? {foldDiary:diary} : {}),
    ...(outcome ? {foldOutcome:outcome} : {}), ...(value === undefined ? {} : {foldValue:value}) };
}
function answer(t, topic, desktop) {
  let failure = '';
  if (t.status === 'failed') {
    const http=explain(t.upstream);
    if (http) failure=http+(t.cards?.length?' 已完成的工具记录保留在上方。':'');
    else if (desktop && t.failure==='GATEWAY_ERROR') failure='模型网关在响应中报告错误，未重放已开始的回复。';
    else if (desktop && ['INVALID_RESPONSE','INVALID_STREAM'].includes(t.failure)) failure='上游响应格式异常或数据流不完整，请检查该模型的 API 协议。';
    else if (t.cards?.length) {
      // Card status describes one call, not why the whole turn stopped.
      switch (t.toolFailure ?? t.failure) {
        case 'HTTP_503': failure = '模型服务暂不可用（HTTP 503），未能继续回复。'; break;
        case 'INCOMPLETE': failure = '本轮回复不完整。请先核对上方工具结果，再决定是否继续。'; break;
        case 'TOOL_EXECUTION_FAILED': failure = '工具执行未能确认，请先核对执行结果。'; break;
        case 'TIMEOUT': failure = '本轮等待超时，请先核对上方工具结果。'; break;
        default: failure = '本轮未能完成。工具执行状态见上方记录。';
      }
    } else if (t.files?.length && !t.userRemoved && !t.partial && !t.assistant) {
      const reason = t.failure;
      if (reason==='PROMPT_UNAVAILABLE'||reason==='PROMPT_TIMEOUT') failure='角色提示词未加载，尚未请求模型。请检查角色设置后重试。';
      else if (reason==='CONTEXT_LIMIT'||reason==='PROMPT_LIMIT') failure='超出模型上下文容量，请压缩对话或分批发送附件。';
      else if (reason==='HTTP_413') failure='模型网关拒绝了过大的请求（HTTP 413），请分批发送。';
      else if (reason==='FORBIDDEN') failure='本轮授权不可用，请检查模型、话题及附件授权。';
      else if (/^HTTP_\d{3}$/.test(reason)) failure='模型服务请求失败（'+reason.replace('_',' ')+'）。请检查服务状态和模型是否支持该附件。';
      else failure=reason==='TIMEOUT'?'本轮等待超时，未收到回复。':'这条含附件的消息未收到回复，未能确定失败原因。请重试。';
    }
    else if (desktop && !t.background && !t.partial && !t.assistant) failure = '本轮未收到完整回复。';
  }
  const content = [t.assistant ?? t.partial, failure].filter(Boolean).join('\n\n');
  const segments = t.cards?.flatMap(c=>[
    ...(cardProgress(c)?[{content:cardProgress(c)}]:[]),{tool_calls:[nativeCall(c)]}]);
  if (segments && content) segments.push({content});
  return content || segments ? {
    ...(segments ? { assistantSegments:segments } : {}), id: t.runId, role: 'assistant', name: t.assistantStamp?.name ?? topic.ownerId, agentId: topic.ownerId,
    ...(t.assistantStamp ? { timestamp:t.assistantStamp.at } : {}),
    ...(desktop && t.retryLog ? {foldRetries:structuredClone(t.retryLog)} : {}),
    topicId: topic.topicId, content, finishReason: t.status === 'completed' ? 'completed' : t.status === 'cancelled' ? 'cancelled' : 'failed',
    ...(t.assistantUpdatedAt ? { updatedAt:t.assistantUpdatedAt } : {}) } : null;
}
// Attach only to a UI copy, never the memoized transcript, title, archive or model input.
export function inkForDisplay(packets, policy) {
  if (!packets?.length || !policy?.unseal) return row => row;
  const byRun = new Map(packets.map(packet => [packet.runId, packet]));
  return row => {
    const packet = row?.role === 'assistant' && (row.finishReason === 'completed' || row.finishReason === 'cancelled') && byRun.get(row.id);
    if (!packet) return row;
    const entries = policy.unseal(packet);
    if (!entries.length) return row;
    const remaining = new Set(entries);
    const segments = (row.assistantSegments ?? [{content:row.content}]).map(segment => {
      if (!segment.tool_calls) return segment;
      return {...segment,tool_calls:segment.tool_calls.map(call => {
        const match = call.foldStatus === 'ok' && entries.find(e => e.callId === call.id &&
          e.tool === call.function.name && remaining.has(e));
        if (!match) return call;
        remaining.delete(match);
        return {...call,foldInk:match.text};
      })};
    });
    // v1 entries without a call id and tools without a display card: don't guess by name/order.
    if (row.finishReason === 'cancelled' && remaining.size === entries.length) return row;
    if (row.finishReason === 'completed' && remaining.size) segments.unshift({tool_calls:Array.from(remaining,({tool,text},i)=>({
      id:`ink-${row.id}-${i}`, type:'function', function:{name:tool,arguments:'{}'},
      foldInkOnly:true, foldInk:text, foldStatus:'ok',
    }))});
    return {...row,assistantSegments:segments};
  };
}
const rowCacheByIdentity = new WeakMap();
const prefixMemoByIdentity = new WeakMap();

function getTurnRowCache(identity) {
  if (typeof identity !== 'function') return null;
  let cache = rowCacheByIdentity.get(identity);
  if (!cache) {
    cache = new WeakMap();
    rowCacheByIdentity.set(identity, cache);
  }
  return cache;
}

function cloneCachedRow(row) {
  return row.attachments ? { ...row, attachments: [...row.attachments] } : { ...row };
}

export function toRows(turns, identity, binding = topic, desktop = false) {
  const turnCache = getTurnRowCache(identity);
  const bindingOwner = binding?.ownerId;
  const bindingTopic = binding?.topicId;
  const prev = turnCache ? prefixMemoByIdentity.get(identity) : null;
  let out = [];
  let startIdx = 0;
  if (
    prev
    && prev.ownerId === bindingOwner
    && prev.topicId === bindingTopic
    && prev.len > 0
    && turns.length >= prev.len
    && turns.length - prev.len <= 8
    && turns[0] === prev.first
    && turns[prev.len - 1] === prev.last
    && prev.last?.status !== 'pending'
  ) {
    let samePrefix = true;
    for (let i = 0; i < prev.len; i++) {
      if (turns[i] !== prev.turns[i]) {
        samePrefix = false;
        break;
      }
    }
    if (samePrefix) {
      out = prev.rows.slice();
      startIdx = prev.len;
    }
  }

  for (let i = startIdx; i < turns.length; i++) {
    const t = turns[i];
    const cacheable = Boolean(turnCache && t && typeof t === 'object' && t.status !== 'pending');
    if (cacheable) {
      const hit = turnCache.get(t);
      if (hit && hit.ownerId === bindingOwner && hit.topicId === bindingTopic) {
        for (let j = 0; j < hit.rows.length; j++) out.push(cloneCachedRow(hit.rows[j]));
        continue;
      }
    }
    const q = question(t, identity);
    const a = answer(t, binding, desktop);
    const rows = [];
    if (q) rows.push(q);
    if (a) rows.push(a);
    if (cacheable) {
      turnCache.set(t, { ownerId: bindingOwner, topicId: bindingTopic, rows });
      for (let j = 0; j < rows.length; j++) out.push(cloneCachedRow(rows[j]));
    } else {
      for (let j = 0; j < rows.length; j++) out.push(rows[j]);
    }
  }

  if (turnCache && turns.length > 0 && turns[turns.length - 1]?.status !== 'pending') {
    prefixMemoByIdentity.set(identity, {
      ownerId: bindingOwner,
      topicId: bindingTopic,
      turns,
      len: turns.length,
      first: turns[0],
      last: turns[turns.length - 1],
      rows: out.slice(),
    });
  }
  return out;
}

// The renderer acknowledges only after accept(). A missed notification cannot
// strand a terminal reply. Browser reload or topic change starts a fresh cursor.
const defaultTopic = topic;
export function createView(snapshot, identity, queues, questionAge, topic = defaultTopic, desktop = false, thoughtClock) {
  let cursor, wake;
  let version = 0;
  function dirty(event) {
    if (cursor && (event?.replacing || event?.restored || event?.type === 'revised')) cursor.refresh = true;
    if (cursor && event?.retracted) cursor.retracted = event;
    if (cursor && ['started','settled','queue'].includes(event?.type)) cursor.queueChanged = true;
    version++; wake?.();
  }
  function reset() {
    cursor = undefined;
    wake?.();
    wake = undefined;
  }
  function subscribe() {
    reset();
    cursor = { key: randomUUID(), ack: 0, version: -1, revision: -1, text: '' };
    return cursor.key;
  }
  async function pull(key, ack) {
    const c = cursor;
    if (!c || c.key !== key || c.ack !== ack || wake) throw Error('STALE_VIEW');
    if (c.version === version) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 1500);
        wake = () => { clearTimeout(timer); resolve(); };
      });
      if (wake && cursor === c) wake = undefined;
      if (cursor !== c) throw Error('STALE_VIEW');
      if (c.version === version) return null;
    }
    const next = snapshot(c.revision);
    const fresh = c.revision < 0;
    const t = next.turns ? next.turns.at(-1) : c.last;
    const live = next.live;
    const frame = { turns: [], changes: [], activity: [] };
    if (fresh || next.revision > c.revision + 2 || (c.last?.status === 'pending' && c.last.runId !== t?.runId)) frame.reset = true;
    if (c.refresh) { frame.reset = true; c.refresh = false; }
    if (queues && (fresh || c.queueChanged || frame.reset)) {
      frame.queues = [queues()];
      c.queueChanged = false;
    }
    if (c.retracted) {
      frame.turns.push({ topic, id:c.retracted.runId, entryId:c.retracted.retracted, phase:'retracted' });
      frame.reread = [topic];
      delete c.retracted;
      c.text = '';
    }
    if (t?.background && !live && t.status==='unanswered' && next.revision!==c.revision) frame.reset=true;
    if (t && (live || (!fresh && !frame.reset && next.revision !== c.revision && !frame.reread))) {
      const item = identity(t);
      const turn = { topic, id: t.runId, entryId: t.requestId, questionId: item.id,
        questionAgeMs: questionAge ? questionAge(t.runId) : Math.max(0, Date.now() - item.at), phase: live ? 'streaming' : t.status };
      if (t.runId !== c.last?.runId) {
        c.text = '';
        const q=question(t,identity);if(q)frame.changes.push({topic,upsert:q});
      }
      if (live) {
        if (desktop && /^HTTP [45]\d\d · \d+ 秒后重试 [1-5]\/5$/.test(live.activity)) turn.retryStatus=live.activity;
        if(desktop && live.retryWait)turn.retryWait=live.retryWait;
        if (live.runId !== t.runId) throw Error('INVALID_RUN');
        if (t.assistantStamp) turn.foldStamp = { ...t.assistantStamp };
        if (frame.reset || t.runId !== c.last?.runId) { c.cardCount = 0; c.text=''; }
        const head=live.cards?.[c.cardCount??0];
        const prefix=head && (head.service || head.progress) ? (cardProgress(head)??'') : live.text;
        if (!prefix.startsWith(c.text)) {
          frame.reset = true; c.text = ''; c.cardCount=0;
        }
        const append = [];
        if (live.cards) {
          for (const card of live.cards.slice(c.cardCount ?? 0)) {
            if(card.service || card.progress) {
              const extra=cardProgress(card)?.slice(c.text.length);
              if(extra) append.push({text:extra});
              c.text='';
            }
            append.push({calls:[nativeCall(card)]});
          }
          c.cardCount = live.cards.length;
        }
        if (live.text !== c.text) append.push({ text:live.text.slice(c.text.length) });
        if (append.length) turn.append = append;
        c.text = live.text;
        frame.activity.push({ id: t.runId, topic });
        if (live.phase === 'unsaved') { frame.unsaved = true; frame.storage = live.storage; frame.saveRunId = live.runId; }
      } else {
        const message = answer(t, topic, desktop);
        if (message) frame.changes.push({ topic, upsert: message });
        if (t.status === 'failed') turn.error = t.failure ?? 'FAILED';
        c.text = '';
      }
      frame.turns.push(turn);
    }
    // Display-only channel. Keep this out of answer(), toRows(), append and tool replay.
    if (desktop) {
      const notes = [];
      function project(row, prior) {
        const id = row.runId, text = row.reasoning ?? '';
        const current = new Map();
        if (!text) {
          if (prior?.size) notes.push({id, text:''});
          return current;
        }
        const spans = thoughtClock?.(id) ?? [{start:0}];
        for (const [index, {start, afterCall, ...clock}] of spans.entries()) {
          const part = text.slice(start, spans[index+1]?.start);
          const old = prior?.get(afterCall);
          current.set(afterCall, {text:part, thinking:clock.thinking});
          if (old?.text === part && old.thinking === clock.thinking) continue;
          const append = !!old?.text && part.length > old.text.length && part.startsWith(old.text);
          notes.push({id, ...(afterCall ? {afterCall} : {}), text:append ? part.slice(old.text.length) : part,
            ...(prior ? {append} : {}), ...clock});
        }
        return current;
      }
      if (frame.reset) {
        for (const row of next.turns ?? snapshot().turns) {
          if (row.status === 'completed' && row.reasoning) project(row);
        }
      }
      if (live) {
        const prior = !frame.reset && live.runId === c.last?.runId ? c.thought : undefined;
        c.thought = project(live, prior);
      } else {
        // A fast response may settle before any streaming frame, or redraw the tool cards.
        if (!frame.reset && t && frame.turns.some(turn => turn.id === t.runId) && (c.thought?.size || t.reasoning)) {
          if (t.status === 'completed' && t.reasoning) project(t);
          else notes.push({id:t.runId, text:''});
        }
        c.thought = undefined;
      }
      if (notes.length) frame.foldThoughts = notes;
    }
    Object.assign(c, { last: t, revision: next.revision, version, ack: ack + 1 });
    return frame;
  }

  return { subscribe, pull, dirty, reset, isCurrent:key=>!!cursor && cursor.key===key };
}
