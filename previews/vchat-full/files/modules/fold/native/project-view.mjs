import { randomUUID } from 'node:crypto';
import { topic } from './owner.mjs';
import {cardArguments,cardProgress} from '../runtime/tool-cards.mjs';

function question(t, identity) {
  const { id, name, timestamp, attachments=[], delivery } = identity(t);
  if (t.userRemoved) return null;
  return { id, role: 'user', ...delivery?.source, name, timestamp, content: t.user, attachments,
    ...(t.userUpdatedAt ? { updatedAt:t.userUpdatedAt } : {}) };
}
function nativeCall({ id, name, key, state, value, outcome, service, pi }) {
  return { id, type:'function', function:{ name, arguments:pi ? '{}' : JSON.stringify(cardArguments({name,key,service})) }, foldStatus:state, ...(pi ? {foldPi:true} : {}),
    ...(outcome ? {foldOutcome:outcome} : {}), ...(value === undefined ? {} : {foldValue:value}) };
}
function answer(t, topic) {
  const content = t.assistant ?? t.partial ?? '';
  const segments = t.cards?.flatMap(c=>[
    ...(cardProgress(c)?[{content:cardProgress(c)}]:[]),{tool_calls:[nativeCall(c)]}]);
  if (segments && content) segments.push({content});
  return content || segments ? {
    ...(segments ? { assistantSegments:segments } : {}), id: t.runId, role: 'assistant', name: t.assistantStamp?.name ?? topic.ownerId, agentId: topic.ownerId,
    ...(t.assistantStamp ? { timestamp:t.assistantStamp.at } : {}),
    topicId: topic.topicId, content, finishReason: t.status === 'completed' ? 'completed' : t.status === 'cancelled' ? 'cancelled' : 'failed',
    ...(t.assistantUpdatedAt ? { updatedAt:t.assistantUpdatedAt } : {}) } : null;
}
export function toRows(turns, identity, binding = topic) {
  return turns.flatMap(t => [question(t, identity), answer(t, binding)].filter(Boolean));
}

// The renderer acknowledges only after accept(). A missed notification cannot
// strand a terminal reply. Browser reload or topic change starts a fresh cursor.
const defaultTopic = topic;
export function createView(snapshot, identity, queues, questionAge, topic = defaultTopic) {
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
        frame.changes.push({ topic, upsert: question(t, identity) });
      }
      if (live) {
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
        const message = answer(t, topic);
        if (message) frame.changes.push({ topic, upsert: message });
        if (t.status === 'failed') turn.error = t.failure ?? 'FAILED';
        c.text = '';
      }
      frame.turns.push(turn);
    }
    Object.assign(c, { last: t, revision: next.revision, version, ack: ack + 1 });
    return frame;
  }

  return { subscribe, pull, dirty, reset, isCurrent:key=>!!cursor && cursor.key===key };
}
