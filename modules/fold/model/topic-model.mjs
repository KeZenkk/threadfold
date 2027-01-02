import { replayProse } from '../runtime/tool-cards.mjs';
import { lightMemo } from './lightmemo.mjs';
import { modelConfigs } from './model-catalog.mjs';
import { isDeepStrictEqual } from 'node:util';
import { validateReasoningEffort, profileRevocation } from '../runtime/model-profile.mjs';
import { createResponder, respond } from '../runtime/agent.mjs';
import { createSemanticSummarizer, planTurnCompaction } from '../runtime/compact-summary.mjs';
import { createCacheStats } from '../runtime/request-meter.mjs';

export function createTopicModel(publish, optionalPacks = []) {
  const grants = new Map();
  let active = null;
  const configs = () => Array.from(grants.values(), grant => grant.profile.config);

  function state() {
    return { modelId: active?.profile.config.modelId ?? null, online: !!active?.online, usage: active?.usage ?? null };
  }

  function notify() {
    try { publish(state()); } catch { /* A disposed window cannot undo a grant change. */ }
  }

  function dispose(grant) {
    grant.cacheStats?.forEach(c => c.clear());
    grant.cacheStats?.clear();
    grant.controller.abort();
    grant.memory?.revoke?.();
    grant.profile.revoke();
    grant.resources?.revoke();
  }

  // Keep one responder (and prefix meter) per binding, not per turn.
  function configure(grant, profile, note = grant.note, memory = grant.memory) {
    const controller = new AbortController();
    const { prompt } = grant;
    const source = memory ? {
      signal: prompt?.signal,
      async snapshot(signal, user, activity) {
        const base = await prompt?.snapshot(signal, user, activity);
        signal.throwIfAborted();
        prompt?.signal?.throwIfAborted();
        const optional = await memory.recall(user, signal);
        signal.throwIfAborted();
        if (typeof optional !== 'string') throw new Error('PROMPT_UNAVAILABLE');
        return { ...base, optional: [base?.optional, optional].filter(Boolean).join('\n\n') };
      },
    } : prompt;
    const readers = note ? [...grant.readers, note.reader] : grant.readers;
    const packs = readers.map(reader => ({ id: reader === note?.reader ? 'note' : reader.name,
      version: '1', loaded: true, manual: reader.description, readers: [reader] }));
    if (memory?.allowSearch === true) packs.push(lightMemo(memory, controller.signal, () => grant.current));
    packs.push(...grant.packs);
    const wrap = entries => entries.map(pack => ({ ...pack, readers: pack.readers.map(reader => ({
      ...reader, async read(args, signal, callId) {
        const row = grant.current;
        const review=reader.effect==='review';
        const text = await (review ? reader.read(args,signal,callId,row?.id) : reader.read(args,signal));
        if (!review && row && grant.current === row && !signal.aborted) row.reads++;
        return text;
      },
    })) }));
    const abilities=wrap(packs);
    const dynamic=source?.services ? {...source,async discover(...args) {
      const bound=await source.services.open(profile,...args);
      return {...bound,packs:wrap(bound.packs)};
    }} : source;
    const modelKey = `${profile.config.baseUrl}\0${profile.config.modelId}`;
    const cacheMap = (grant.cacheStats ??= new Map());
    let cacheTracker = cacheMap.get(modelKey);
    if (!cacheTracker) {
      cacheTracker = createCacheStats(10);
      cacheMap.set(modelKey, cacheTracker);
    }
    const run = createResponder(profile, dynamic, ({ runId, usage, foldedGroups, requestBytes, estimatedInputTokens, summary }) => {
      const row = grant.current;
      if (active !== grant || controller.signal.aborted || row?.id !== runId) return;
      if (!row.total) row.total = { ...usage };
      else for (const key of Object.keys(usage)) {
        const a = row.total[key], b = usage[key];
        row.total[key] = a == null || b == null || !Number.isSafeInteger(a + b) ? null : a + b;
      }
      row.last = usage;
      (row.hops ??= []).push({input:usage.input,output:usage.output,cached:usage.cacheRead,...(summary ? {summary} : {})});
      row.requests++;
      if (estimatedInputTokens !== undefined) (row.budget ??= []).push({foldedGroups,requestBytes,estimatedInputTokens});
    }, abilities, profile.evidence, grant.fixedTools, cacheTracker);
    grant.controller?.abort();
    if (grant.memory !== memory) grant.memory?.revoke?.();
    if (profile !== grant.profile) grant.usage = null;
    Object.assign(grant, { profile, run, controller, note, memory, cacheTracker });
  }

  function activate(profile, prompt, resources, readers = [], saved, {approvedRuns = [], fixedTools = false, packs = optionalPacks} = {}) {
    const grant = { fixedTools, packs, prompt, resources, readers, online: true, runs: new Set(approvedRuns), models: modelConfigs(profile.config, saved) };
    configure(grant, profile);
    const address = profile.config.baseUrl;
    const previous = grants.get(address);
    grants.set(address, grant);
    active = grant;
    if (previous) dispose(previous);
    notify();
  }

  function sources() {
    const memory = active?.memory?.recall.status() ?? null;
    return { tools: active?.note?.name ?? null,
      memory: active?.memory?.allowSearch ? { ...memory, allowSearch: true } : memory };
  }

  function setSource(signal, kind, value) {
    if (!active || signal !== active.controller.signal || signal.aborted) throw new Error('FORBIDDEN');
    if (kind === 'tools') configure(active, active.profile, value);
    else if (kind === 'memory') configure(active, active.profile, active.note, value);
    else throw new Error('INVALID_SOURCE');
  }

  // Clear the whole in-memory outbound prefix, including
  // answers that might quote an earlier source or depend on such a quote.
  function forget(signal, role) {
    if (!active || signal !== active.controller.signal || signal.aborted) throw new Error('FORBIDDEN');
    // The UI promises topic isolation, including providers not currently selected.
    for (const [address, grant] of grants) {
      if (grant === active) continue;
      grants.delete(address);
      dispose(grant);
    }
    if (active.resources || active.readers.length) {
      active.resources?.revoke();
      Object.assign(active, { prompt: role, resources: null, readers: [] });
    }
    active.cacheStats?.forEach(c => c.clear());
    active.cacheStats?.clear();
    configure(active, active.profile, null, null);
    active.runs.clear();
    active.current = undefined;
    active.usage = null;
    notify();
  }

  function select(choice, catalog) {
    if (!active) return false;
    if (typeof choice === 'boolean') {
      active.online = choice;
    } else {
      if (!choice || typeof choice !== 'object' || Object.keys(choice).length !== 3) return false;
      const { provider, modelId, reasoningEffort } = choice;
      const grant = grants.get(provider);
      if (!grant) return false;
      const { config } = grant.profile;
      const variants = catalog ?? grant.models;
      if (variants.get(modelId)?.baseUrl !== provider) return false;
      if (catalog || modelId !== config.modelId || reasoningEffort !== (config.reasoningEffort ?? null)) {
        const next = { ...variants.get(modelId) };
        if (reasoningEffort === null) delete next.reasoningEffort;
        else next.reasoningEffort = validateReasoningEffort(reasoningEffort);
        configure(grant, Object.freeze({ ...grant.profile, config: Object.freeze(next) }));
        grant.models = variants;
        grant.models.set(modelId, grant.profile.config);
      }
      active = grant;
      active.online = true;
    }
    notify();
    return true;
  }

  function revokeProvider(address) {
    const grant = grants.get(address);
    if (!grant) return false;
    grants.delete(address);
    dispose(grant);
    if (active === grant) {
      active = grants.values().next().value ?? null;
      notify();
    }
    return true;
  }

  function revoke() {
    if (!active && !grants.size) return;
    active = null;
    for (const grant of grants.values()) dispose(grant);
    grants.clear();
    notify();
  }

  function bindRun() {
    const grant = active;
    if (!grant?.online) return { mode: 'offline', execute: respond };
    // Source changes mutate the grant in place. Pin this generation before begin.
    const { run, controller: { signal: revoked } } = grant;
    return { mode: 'online', revoked, ink:grant.profile.evidence?.ink, desktop:grant.profile.desktop===true,
      execute: input => online(input, grant, run, revoked),
      commitReplay(id) {
        if (!revoked.aborted && grant.controller.signal === revoked) grant.runs.add(id);
      } };
  }

  async function online(input, grant, run, revoked) {
    revoked.throwIfAborted();

    // The pending question is a one-run input, not permission to replay it.
    const row = grant.current = { id: input.runId, requests: 0, reads: 0 };
    const signal = AbortSignal.any([input.signal, revoked]);
    const allowedTurns = [];
    for (const turn of input.history.turns) {
      if (turn.runId === input.runId ? turn.status !== 'pending' : turn.background || !grant.runs.has(turn.runId)) continue;
      if (turn.status === 'cancelled') {
        if (grant.profile.desktop && !turn.userRemoved && turn.user.trim()) {
          const {assistant,inkOffsets} = replayProse(turn);
          const text = assistant ?? turn.partial ?? '';
          allowedTurns.push({runId:turn.runId,user:turn.user,status:'unanswered',inkOffsets,
            assistant:text + (text ? '\n' : '') + '[上一轮回复已中止，工具可能已执行，请先核对进度。]'});
        }
      } else if (turn.status !== 'failed') allowedTurns.push(turn);
      // Sanitize before media loading, River pairs, and model projection. Never synthesize a completed pair.
      else if (grant.profile.desktop && !turn.userRemoved && turn.user.trim()) {
        allowedTurns.push({runId:turn.runId, user:turn.user, status:'unanswered',
          assistant:'[上一轮回复未完成，工具可能已执行。请先核对结果，不要重复执行已完成的操作。]'});
      }
    }
    const completedIds = new Set(allowedTurns.filter(t => t.status === 'completed').map(t => t.runId));
    const checkpoints = Array.isArray(input.history.checkpoints)
      ? input.history.checkpoints.filter(cp => cp?.coveredRuns?.length && cp.coveredRuns.every(id => completedIds.has(id)))
      : [];
    let answer;
    try {
      answer = await run({
        ...input, signal, history: { turns: allowedTurns, checkpoints },
        onSystemTokens: n => { if (active === grant && grant.current === row && Number.isFinite(n) && n >= 0) grant.systemTokens = n; },
        delta(chunk, mode) { if (!signal.aborted) input.delta(chunk, mode); },
      });
    } finally {
      if (active === grant && grant.current === row && row.total && !signal.aborted) {
        const latest = grant.note || grant.readers.length || grant.memory?.allowSearch || grant.packs.length || grant.prompt?.services ? { ...row.total, requests: row.requests, reads: row.reads } :
          Object.values(row.total).some(n => n !== null) ? row.total : null;
        if (!isDeepStrictEqual(grant.usage, latest)) {
          grant.usage = latest;
          notify();
        }
      }
    }
    signal.throwIfAborted();
    return answer;
  }

  // A separately approved title uses no role template, files, readers or chat history.
  async function suggestTitle(input) {
    const grant = active;
    const title = createResponder(grant.profile, {
      snapshot: () => ({ system: '请为用户的首条消息拟一个简洁的话题标题，只输出单行标题，不回答问题，不加引号。' }),
    });
    const signal = input.signal ? AbortSignal.any([grant.controller.signal,input.signal]) : grant.controller.signal;
    const text = await title({ runId: input.runId, signal,
      history: { turns: [input.history.turns[0]] }, delta() {} });
    return text.trim().split(/[\r\n]/, 1)[0];
  }

  async function compactTurns({ history, manual = false, throughRunId, systemTokens, signal }) {
    const grant = active;
    if (!grant?.online || grant.profile.desktop !== true) return { ok: false, reason: 'UNAVAILABLE' };
    const allowedTurns = (history?.turns ?? []).filter(t => t.status !== 'failed' && !t.background && grant.runs.has(t.runId));
    const completedIds = new Set(allowedTurns.map(t => t.runId));
    const checkpoints = (history?.checkpoints ?? []).filter(cp => cp?.coveredRuns?.length && cp.coveredRuns.every(id => completedIds.has(id)));
    const plan = planTurnCompaction(allowedTurns, checkpoints, grant.profile.config.contextWindow, {
      manual, throughRunId, systemTokens: systemTokens ?? grant.systemTokens ?? 0,
      pressureRatio: grant.profile.compactThresholds?.pressureRatio,
    });
    if (!plan) return { ok: false, reason: 'NOT_NEEDED' };
    const merged = AbortSignal.any([signal, grant.controller.signal, profileRevocation(grant.profile)].filter(Boolean));
    try {
      merged.throwIfAborted();
      if (grant.profile.checkSelection) await grant.profile.checkSelection();
      merged.throwIfAborted();
      const res = await createSemanticSummarizer(grant.profile).summarizeTurns(plan, merged);
      if (active !== grant || merged.aborted) return { ok: false, reason: 'ABORTED' };
      if (grant.profile.checkSelection) await grant.profile.checkSelection();
      merged.throwIfAborted();
      return res;
    } catch {
      return { ok: false, reason: merged.aborted ? 'ABORTED' : 'FAILED' };
    }
  }

  function providers() {
    return Array.from(grants, ([provider, grant]) => ({ provider, modelIds: [...grant.models.keys()],
      efforts: Array.from(grant.models.values(), item => item.reasoningEffort ?? null) }));
  }

  return { activate, select, revokeProvider, revoke, bindRun, suggestTitle, sources, setSource, forget, compactTurns,
    get cacheStats() { return active?.online ? active.cacheTracker?.stats() : undefined; },
    get contextWindow() { return active?.online ? active.profile.config.contextWindow : null; },
    get compactThresholds() { return active?.online ? active.profile.compactThresholds : undefined; },
    get systemTokens() { return active?.online ? (active.systemTokens ?? 0) : 0; },
    get canCompactTurns() { return !!active?.online && active.profile.desktop === true; },
    get online() { return !!active?.online; },
    hasGrant: address => grants.has(address),
    retainReplay(ids) {
      for (const grant of grants.values()) {
        for (const id of grant.runs) if (!ids.has(id)) grant.runs.delete(id);
      }
    },
    permitsReplay: id => !!active?.online && active.runs.has(id),
    runUsage(id) {
      const row=active?.current;
      if (!row || row.id !== id) return null;
      return {requests:row.requests, reads:row.reads, hops:row.hops?.slice(), ...(row.budget ? {budget:structuredClone(row.budget)} : {}), total:row.total && {...row.total}, last:row.last && {...row.last}};
    },
    get identity() { return active?.controller.signal; }, get config() { return active?.profile.config; } };
}
