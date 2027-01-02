import {delivery,modelText} from './delivery.mjs';
import { randomUUID } from 'node:crypto';
import { openRegistry } from '../runtime/registry.mjs';
import { topicSessions } from '../runtime/topic-sessions.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { createTopicModel } from '../model/topic-model.mjs';
import { classify as legacyClassify, lease, openPilotOwner, validSubmit, topic as legacyTopic, sameTopic } from './owner.mjs';
import { canRegenerate, isId, openHistory } from '../runtime/history.mjs';
import { createHash } from 'node:crypto';

import {readPrefix} from './transfer.mjs';
import {isDeepStrictEqual} from 'node:util';
import { createView, toRows, inkForDisplay } from './project-view.mjs';
import { planEdit } from './edits.mjs';

const reject = code => ({ success: false, code, error: code });
// Internal test host only: the renderer cannot pick a profile, root or destination.
export async function openPilotPort(root, loopbackPort, { historyFactory = openHistory, continuity, sampleTools = false, binding, changed, settings, prefixPin, flowForTopic, compact=false, daily=false, desktop=false } = {}) {
  const topic = binding ? Object.freeze({...binding}) : legacyTopic;
  const classify = binding ? value => sameTopic(value,topic) ? 'pilot' : 'denied' : legacyClassify;
  if (settings && !continuity) throw Error('INVALID_GRANT');
  if (!settings && (!Number.isInteger(loopbackPort) || loopbackPort < 1024 || loopbackPort > 65535)) throw Error('INVALID_PORT');
  const release = await lease(root);
  const model = createTopicModel(() => {});
  try {
    const prefix=await readPrefix(root,topic,prefixPin);
    const importedIds=new Set(prefix.map(m=>m.id));
    const rowsFor=turns=>toRows(turns,identity,topic,desktop);
    const visible=turns=>[...structuredClone(prefix),...rowsFor(turns)];
    const registry = await openRegistry(root);
    const owner = await openPilotOwner(root, registry, topic);
    const topics = new Map();
    const profile = settings ? null : createModelProfile({ modelId: 'fold-s12', contextWindow: 8192,
      baseUrl: `http://127.0.0.1:${loopbackPort}/v1` }, 'synthetic-only');
    let view, history, finish;
    let toolStamp, displayName, closing = false, revoked = false;
    const open = async dir => (history = await historyFactory(dir,undefined,{
      compact, assistantName:()=>displayName, daily, stopAdmission:()=>closing || revoked,
    }));
    const pool = topicSessions(root, registry, topics, (_scope, event) => {
      view.dirty(event);
      if (['started','settled','revised'].includes(event.type)) changed?.(event);
      if (event.type === 'settled' && event.status === 'completed') schedule();
      if (finish && (event.type === 'started' || event.type === 'settled')) {
        finish.accept(event);
      }
    }, open, () => model);
    const row = await pool.directory.select(owner.agentId, owner.topicId);
    const session = topics.get(row.scope);
    if (!session) throw Error('NO_SESSION');
    const initialTurns=session.snapshot().turns;
    initialTurns.forEach(owner.identity);
    const stored=session.mailbox();
    [...stored.queue,...stored.returned].forEach(owner.identity);
    await owner.reconcile(history.admission,initialTurns,stored);
    let restored = null, selection, current;
    revoked = history.requiresGrant === true;
    if (continuity !== undefined) {
      const { serviceId, epoch, enabled } = continuity ?? {};
      if (!isId(serviceId) || !Number.isSafeInteger(epoch) || epoch < 1 || typeof enabled !== 'boolean') throw Error('INVALID_GRANT');
      selection=settings?.(topic,owner,serviceId,epoch,()=>view.dirty());
      const binding = selection?.policy ?? createHash('sha256').update(JSON.stringify(['synthetic-text-v1',topic.ownerType,topic.ownerId,
        topic.topicId,owner.agentId,owner.topicId,profile.config.baseUrl,profile.config.modelId,serviceId])).digest('hex');
      restored = await history.bindReplay({binding, epoch, revoked:!enabled, policy:selection?.policy});
      revoked = restored === null;
    }
    const sample = sampleTools === true && !revoked ? (await import('./sample-reader.mjs')).sampleReader() : null;
    const identity=t=>{
      const item=owner.identity(t);
      return t.files ? {...item,attachments:selection.media.rows(t.files)} : item;
    };
    const activate=(next,runs,prompt,packs)=>{
      if (packs && sample) throw Error('INVALID_ABILITY_FIXTURE');
      model.activate(next,prompt,undefined,sample ? [sample.reader] : [],undefined,
        {approvedRuns:runs ?? [],fixedTools:!!sample || next.fixedTools===true,packs});
    };
    if (revoked) profile?.revoke();
    else if (profile) activate(profile,restored);
    // On cold open there is no active run. Resolve the same desktop scope without
    // sending a request, granting replay or altering the selected preset.
    let coldInk;
    if (!revoked && selection && history.inkPackets?.()?.length) {
      let profile;
      try {
        ({profile} = await selection.resolve());
        if (profile.desktop) coldInk = profile.evidence?.ink;
      } catch { /* Offline/locked: the transcript remains readable without Ink. */ }
      finally { profile?.revoke(); }
    }
    function displayInk() {
      const policy = !closing && !revoked && (current ? model.bindRun().ink : coldInk);
      return inkForDisplay(policy && history.inkPackets?.(), policy);
    }
    async function registerFile(record) {
      if (!selection || closing || revoked) return false;
      try {return await selection.register(record);}
      catch (error) {if (error.message==='FOLD_MODEL_DENIED') return false; throw error;}
    }
    async function prepare(existingOnly,files) {
      if (!selection) return true;
      let next;
      try { next=await selection.resolve(); }
      catch (error) {
        if (error instanceof SyntaxError || ['ENOENT','ENOTDIR'].includes(error.code) ||
            ['FOLD_MODEL_DENIED','INVALID_PROFILE'].includes(error.message)) return false;
        throw error;
      }
      try {
        if (closing || revoked) return false;
        if (files) await selection.media.authorize(files,next.binding);
        // A display-only rename need not change the model preset or replay policy.
        displayName=next.displayName;
        if (current===next.preset && toolStamp===next.toolStamp) {selection.media.retain(next.binding);return true;}
        if (session.activeRunId) return false;
        const runs=await history.selectReplay({policy:selection.policy,binding:next.binding,legacyBinding:next.legacyBinding,preset:next.preset,existingOnly});
        if (runs===null || closing || revoked) return false;
        model.revoke();
        current=undefined;
        coldInk=undefined;
        activate(next.profile,runs,next.prompt,next.packs);
        selection.media.retain(next.binding);
        current=next.preset;
        toolStamp=next.toolStamp;
        session.refreshIdlePressure?.();
        next=null;
        return true;
      } finally { next?.profile.revoke(); }
    }
    let closed = false, lane = Promise.resolve(), stalled = false;
    const serialize = job => {
      const run = lane.then(job);
      lane = run.then(() => undefined, () => undefined);
      return run;
    };
    function entry(e) {
      const {id,name,timestamp,attachments=[]} = identity(e);
      return {id:e.requestId, message:{ id,role:'user',...owner.identity(e).delivery?.source,name,timestamp,content:e.user,attachments }};
    }
    function queues() {
      const box = session.mailbox();
      return { topic, foldDraft:true, paused: (stalled || box.paused) && box.queue.length ? '等待确认后继续发送' : null,
        queue:box.queue.map(e => ({id:e.requestId, messageId:owner.identity(e).id,role:owner.identity(e).delivery?.source.role??'user',preview:e.user.slice(0,160) || e.files?.[0].name})),
        returned:box.returned.map(entry) };
    }
    queues(); // Verify the persisted intents before any replay or dispatch.
    view = createView(session.peekSnapshot ?? session.snapshot, identity, queues, session.questionAge, topic, desktop, session.thoughtClock);
    function schedule() {
      if (closing || stalled || revoked) return;
      void serialize(async () => {
        const { queue, paused } = session.mailbox();
        if (closing || stalled || revoked || paused || session.activeRunId || !queue.length) return;
        if (!history.permitsQueue(queue[0].requestId) || !await prepare(true) || closing || revoked) throw Error('QUEUE_FORBIDDEN');
        const {requestId,user,files} = queue[0];
        const item=owner.identity(queue[0]);
        if (item.delivery?.trigger==='none') {
          // Queue promotion commits the removal and row together.
          await appendOnly(item,user,true);
          schedule();return;
        }
        const flow=!item.delivery && flowForTopic?.(topic);
        let joined, ack;
        try {
          ack = await session.send({requestId,user,files,revision:session.snapshot().revision,
            ...(item.delivery?{modelText:modelText(item,user)}:{})}, {onRun(id){if(flow?.joinQueued?.(id))joined=id}});
          if (ack.error) throw Error(ack.error);
        } finally { if(joined&&(!ack||ack.error))flow.settle(joined,'failed'); }
      }).catch(() => { stalled = true; view.dirty({type:'queue'}); });
    }
    async function appendOnly(item,user,queued=false) {
      const {revision,turns}=session.snapshot();
      for (const t of turns) {delete t.reasoning;delete t.failure;}
      turns.push({requestId:item.requestId,runId:randomUUID(),user,status:'unanswered',background:true});
      await session.revise(revision,turns,item.requestId,queued);
    }
    async function admit(body,flowSignal,onRun) {
      const snapshot = session.snapshot(), waiting = session.mailbox();
      const { item, replayed, queued, error } = await owner.reserveIntent(body, snapshot, waiting,history.admission);
      if (flowSignal?.aborted) {
        if (item && !replayed && !queued && !error) {
          await owner.reconcile(history.admission, session.snapshot().turns, session.mailbox());
        }
        return reject('CANCELLED');
      }
      if (error) return reject(error);
      if (closing || revoked) return reject(revoked ? 'FORBIDDEN' : 'CLOSED');
      if (body.delivery && replayed) return {success:true,id:item.requestId,messageId:item.id,replayed:true,queued:!!queued};
      if (queued) return {success:true,id:item.requestId,messageId:item.id,replayed:true,queued:true};
      if (!replayed && (snapshot.live || waiting.queue.length)) {
        await session.updateMailbox('enqueue',{requestId:item.requestId,user:body.message.content,files:body.files,...(item.delivery?{background:true}:{})});
        changed?.();
        view.dirty({type:'queue'});
        schedule();
        return {success:true,id:item.requestId,messageId:item.id,replayed:false,queued:true};
      }
      if (item.delivery?.trigger==='none') {
        await appendOnly(item,body.message.content);
        return {success:true,id:item.requestId,messageId:item.id,replayed:false,queued:false};
      }
      const flow = flowForTopic?.(topic);
      let boundRun;
      const admission = {signal:flowSignal, onRun(runId) {
        if(flowSignal) {onRun?.(runId);return;}
        if(flow?.beforeSend({message:body.message,item,replayed,delivery:body.delivery,runId})) boundRun=runId;
      }};
      let ack;
      try {
        ack = await session.send({ requestId: item.requestId, user: body.message.content, files:body.files, revision: item.revision,
        ...(item.delivery?{modelText:modelText(item,body.message.content)}:{}) }, admission);
      } finally {
        if (boundRun && (!ack || ack.error)) flow.settle(boundRun,'failed');
      }
      if (ack.error) return reject(ack.error);
      return { success: true, id: item.requestId, messageId: item.id, replayed, queued: false };
    }
    async function replaceRows(expected, next) {
      if (revoked) throw Object.assign(Error('FORBIDDEN'), {code:'FORBIDDEN'});
      if (closing || session.mailbox().queue.length || session.activeRunId) throw Object.assign(Error('BUSY'), { code:'BUSY' });
      const snapshot = session.snapshot();
      if(prefix.length){
        for(const list of [expected,next]) if(!Array.isArray(list)||!isDeepStrictEqual(list.slice(0,prefix.length),prefix)) throw Object.assign(Error('IMPORTED_READ_ONLY'),{code:'IMPORTED_READ_ONLY'});
        expected=expected.slice(prefix.length);next=next.slice(prefix.length);
      }
      const turns = planEdit(snapshot.turns, identity, expected, next, topic, displayInk(), desktop);
      if (turns) await session.revise(snapshot.revision, turns);
      return { success:true, revision:session.snapshot().revision };
    }
    async function handle(name, body, background, flowSignal,onRun) {
      if (closing || classify(body?.topic) !== 'pilot') return reject('FORBIDDEN');
      if(background) {
        if(revoked || !selection || session.mailbox().queue.some(e=>!history.permitsQueue(e.requestId))) return reject('FORBIDDEN');
        const parsed=delivery(body);
        if(!parsed) return reject('UNSUPPORTED');
        if(importedIds.has(parsed.message.id) || session.snapshot().turns.some(t=>t.runId===parsed.message.id)) return reject('CONFLICT');
        if(!await prepare(owner.hasIntent(parsed.message.id)||session.mailbox().queue.length>0) || closing || revoked) return reject('FORBIDDEN');
        // A scheduled continuation must never become a durable mailbox entry.
        if(flowSignal?.aborted) return reject('CANCELLED');
        if(flowSignal && (session.activeRunId || session.snapshot().live || session.mailbox().queue.length)) return reject('BUSY');
        return admit(parsed,flowSignal,onRun);
      }
      if(name==='fold-compact'){
        if(revoked||!view.isCurrent(body.cursor))return reject('STALE_VIEW');
        if (typeof body.throughMessageId === 'string') {
          if (session.activeRunId) return reject('BUSY');
          const {turns}=session.snapshot();
          const at=turns.findIndex(t=>t.runId===body.throughMessageId || (!t.userRemoved && identity(t).id===body.throughMessageId));
          if (at<0) return reject('STALE_VIEW');
          const end=at+Number(turns[at].runId===body.throughMessageId);
          const last=turns.slice(0,end).findLast(t=>t.status==='completed' && !t.background && !t.userRemoved && !t.images);
          if (!last) return reject('NOT_NEEDED');
          if(!await prepare(true)||closing||revoked)return reject('FORBIDDEN');
          const result=await session.compactIdle(true,last.runId);
          return result.ok ? {success:true} : reject(result.reason);
        }
        if(Object.keys(body).length!==4)return reject('STALE_VIEW');
        if(body.runId===null&&Number.isSafeInteger(body.hop)&&body.hop>=0){
          if(session.activeRunId)return reject('BUSY');
          if(session.pressure?.mode!=='idle'||session.pressure.hop!==body.hop)return reject('STALE_VIEW');
          if(!await prepare(true)||closing||revoked)return reject('FORBIDDEN');
          const res=await session.compactIdle?.(true);
          return res?.ok?{success:true}:reject(res?.reason??'NOT_AVAILABLE');
        }
        if(!isId(body.runId)||!Number.isSafeInteger(body.hop))return reject('STALE_VIEW');
        return session.compact(body.runId,body.hop)?{success:true}:reject('NOT_AVAILABLE');
      }
      if (name==='fold-retry-now') {
        if(closing || revoked || !desktop || !isId(body.runId) || !isId(body.ticket) || !view.isCurrent(body.cursor))return reject('STALE_VIEW');
        return session.retryNow(body.runId,body.ticket)?{success:true}:reject('STALE_VIEW');
      }
      if (name==='fold-retry-save') {
        if (Object.keys(body).length!==3 || !isId(body.runId) || !view.isCurrent(body.cursor) || session.activeRunId!==body.runId) return reject('STALE_VIEW');
        return await session.retry(body.runId) ? {success:true} : reject('NOT_SAVED');
      }
      if (name==='fold-review') {
        if (revoked || !selection?.review || body.ticket?.runId!==session.activeRunId ||
            Object.keys(body).length!==3 || !selection.review.decide(body.ticket,body.decision)) return reject('FORBIDDEN');
        return {success:true}; // Acknowledges a decision, never completion.
      }
      if (name === 'submit' || name === 'resume') {
        if (revoked || session.mailbox().queue.some(e=>!history.permitsQueue(e.requestId))) return reject('FORBIDDEN');
        if (name==='resume' && session.mailbox().queue.length && !await prepare(true)) return reject('FORBIDDEN');

      }
      if (name === 'stop') {
        const ms = body.retractWithinMs;
        if (typeof body.reply !== 'string' || !Number.isSafeInteger(ms) || ms < 0 || ms > 30000) return reject('UNSUPPORTED');
        return session.stopNative(body.reply,ms);
      }
      if (name === 'waiting') {
        const {queue,returned} = session.mailbox();
        const project = state => e => ({...entry(e),topic,state});
        return { success:true,waiting:[...queue.map(project('queued')),...returned.map(project('returned'))] };
      }
      if (['withdraw','resume','confirm-returned'].includes(name)) {
        if(name==='withdraw' && session.mailbox().queue.some(e=>e.requestId===body.id&&e.background))return reject('FORBIDDEN');
        if (name === 'withdraw' && !isId(body.id)) return reject('INVALID');
        if (name === 'confirm-returned' && (!Array.isArray(body.ids) || !body.ids.every(isId))) return reject('INVALID');
        await session.updateMailbox(name,name === 'withdraw' ? body.id : body.ids);
        changed?.();
        if (name === 'resume' || !session.mailbox().queue.length) stalled = false;
        view.dirty({type:'queue'});
        if (name === 'resume') schedule();
        return {success:true};
      }
      if (name === 'submit' && typeof body.removeFrom === 'string') {
        if (body.trigger !== 'reply' || body.immediate !== true ||
            Object.keys(body).some(k => !['topic','removeFrom','trigger','immediate'].includes(k))) return reject('UNSUPPORTED');
        if (session.mailbox().queue.length || session.activeRunId) return reject('BUSY');
        const s = session.snapshot();
        const old = s.turns.find(t => t.runId === body.removeFrom);
        if (old?.userRemoved) return reject('QUESTION_REMOVED');
        if (!canRegenerate(old) || (old.status !== 'completed' && (!desktop || !selection))) return reject('CONFLICT');
        if (!await prepare(true) || revoked || closing) return reject('FORBIDDEN');
        // Explicitly resubmit just the chosen text. Never backfill prior grants or reauthorize files.
        if (!model.permitsReplay(body.removeFrom) && (old.status !== 'failed' || old.files)) return reject('FORBIDDEN');
        const ack = await session.regenerate(body.removeFrom, s.revision);
        if (ack.error) return reject(ack.error);
        return { success:true, id:old.requestId, messageId:owner.identity(old).id, queued:false };
      }
      if (name !== 'submit' || !validSubmit(body,!!selection)) return reject('UNSUPPORTED');
      if(importedIds.has(body.message.id)) return reject('CONFLICT');
      const files=body.message.attachments.length ? selection.media.parse(body.message.attachments) : undefined;
      if (owner.isDelivery(body.message.id)) return reject('CONFLICT');
      if (!await prepare(!!body.receipt || owner.hasIntent(body.message.id),files) || revoked || closing) return reject('FORBIDDEN');
      return admit({...body,files});
    }
    function command(name,body,background=false,flowSignal,onRun) {
      return serialize(()=>flowSignal?.aborted ? reject('CANCELLED') : handle(name,body,background,flowSignal,onRun)).catch(error => {
        if (error.message==='ATTACHMENT_DENIED') return reject('ATTACHMENT_DENIED');
        if (error.code === 'ENOSPC') return reject('FULL');
        if (error.message === 'STALE_ENTRY') return reject('STALE_ENTRY');
        throw error;
      });
    }
    async function drain() {
      if (closing) return false;
      closing = true;
      try {
        await lane;
        // Failed revocation is not a successful close: keep ownership until retried.
        if (revoked && restored !== null) { closing = false; return false; }
        if (!(await pool.close()).every(Boolean)) { pool.resume(); closing = false; return false; }
        await finish?.close();
        await release();
        closed = true;
        model.revoke();
        view.reset();
        return true;
      } catch (error) {
        pool.resume(); closing = false;
        throw error;
      }
    }
    function revokeContinuity() {
      if (closed || closing || restored === null) return Promise.reject(Error('FORBIDDEN'));
      revoked = true;
      coldInk=undefined;
      session.abortIdleCompact?.();
      model.revoke();
      return serialize(async()=>{
        await history.revokeReplay();
        restored = null;
        selection?.media.retain(null);
        return true;
      });
    }
    function attachFinish(factory) {
      if (closing || finish || session.activeRunId) throw Error('INVALID_FINISH_BINDING');
      finish = factory({
        readRows: () => visible((history.peek ? history.peek() : history.read()).turns),
        isClosing: () => closing,
        savedAnswer(id) {
          const t=history.lastCommitted(id);
          return t ? rowsFor([t]).find(m=>m.id===id && m.role==='assistant') ?? null : null;
        },
        titleSource() {
          if (closing || revoked || !model.identity || model.identity.aborted) return null;
          const revision=history.revision;
          const allowed=history.titlePairs(model.permitsReplay);
          if (allowed.length !== 2) return null;
          const titleGrant = model.identity;
          const valid = () => !closing && !revoked && titleGrant === model.identity && !titleGrant.aborted && revision === history.revision;
          return { rows:rowsFor(allowed), valid,
            async generate(text, signal) {
              if (!valid()) throw Error('STALE_TITLE');
              return model.suggestTitle({ runId:allowed[0].runId, signal,
                history:{turns:[{status:'pending',user:text,runId:allowed[0].runId}]} });
            } };
        },
        modelId: () => model.config?.modelId,
        stats: id => model.runUsage(id),
      });
      return finish;
    }
    return { command, deliver:(body,signal,onRun)=>command('submit',body,true,signal,onRun), registerFile:record=>serialize(()=>registerFile(record)), drain, classify, revokeContinuity, attachFinish, activityChanged:()=>view.dirty(), replaceRows: (...args) => serialize(()=>replaceRows(...args)), subscribe: view.subscribe,
      async pull(key,ack) {
        const frame=await view.pull(key,ack);
        if (frame?.changes.some(c => c.upsert?.finishReason === 'completed')) {
          const forDisplay = displayInk();
          for (const change of frame.changes) if (change.upsert) change.upsert = forDisplay(change.upsert);
        }
        if(frame&&!closing){
          if(!revoked&&!session.activeRunId&&!session.pressure)session.refreshIdlePressure?.();
          frame.foldPressure=revoked?null:session.pressure??null;
        }
        const ticket=selection?.review?.ticket;
        if (frame && ticket && !closing && !revoked && ticket.runId===session.activeRunId) frame.foldReview=structuredClone(ticket);
        return frame;
      },
      get unsaved() { return session.snapshot(history.revision).live?.phase==='unsaved'; },
    get busy() { const b=session.mailbox(); return !!session.activeRunId || !!(b.queue.length || b.returned.length); },
      readRows: () => [...structuredClone(prefix), ...rowsFor((session.peekSnapshot ?? session.snapshot)().turns).map(displayInk())],
      retrySave: runId => session.retry(runId),
      get sampleReads() { return sample?.count() ?? 0; },
      get reclaimable() { return !closing && !stalled && !revoked && !selection?.media.pendingImports && !selection?.review?.ticket; },
      get closed() { return closed; },
      get active() { return session.activeRunId; } };
  } catch (error) {
    model.revoke();
    await release();
    throw error;
  }
}
