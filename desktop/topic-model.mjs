import { lightMemo } from './lightmemo.mjs';
import { modelConfigs } from './model-catalog.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateReasoningEffort } from '../runtime/model-profile.mjs';
import { createResponder, respond } from '../runtime/agent.mjs';

export function createTopicModel(publish, optionalPacks = [], readPolicy = () => null) {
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
    const policy = readPolicy?.() ?? null;
    const rawOptional = (typeof optionalPacks === 'function' ? optionalPacks(policy) : optionalPacks) ?? [];
    packs.push(...(policy?.abilityLoading === 'eager' ? rawOptional.map(pack => ({ ...pack, loaded: true })) : rawOptional));
    const continuations = policy && (policy.executionMode === 'guided' || policy.executionMode === 'autonomous')
      ? ({ __proto__: null, '1': 1, '3': 3, '6': 6, '12': 12 }[policy.maxContinuations] ?? 3) : 0;
    const kb = ({ __proto__: null, '8': 8, '16': 16, '32': 32 })[policy?.inkBudgetKb] ?? 16;
    const ink = policy?.inkHandoff === 'session' ? Object.freeze({
      capacity: kb * 1024, adjacentUser: true, mark_history: () => true, resend: () => true,
    }) : undefined;
    const callRecords = new Map();
    const foldVersion = randomUUID();
    const fold = policy?.safeFold === 'auto' ? {
      thresholdBytes: Math.max(512, Math.floor(profile.config.contextWindow *
        (({ __proto__: null, '50': 0.12, '70': 0.2, '85': 0.32 })[policy.foldThreshold] ?? 0.2))),
      resolve({ runId, callIds }) {
        const records = callRecords.get(runId);
        if (!records) return null;
        const picked = [];
        let cursor = 0;
        for (const id of callIds) {
          while (cursor < records.length && records[cursor].callId !== id) cursor++;
          if (cursor === records.length) return null;
          picked.push(records[cursor++]);
        }
        return { version: foldVersion, settled: false,
          summary: '[已折叠只读工具批次 · ' + picked.map(x => `${x.tool}#${x.callId}(${x.bytes}B)`).join(', ') + ']' };
      },
    } : undefined;
    const abilities = packs.map(pack => ({ ...pack, readers: pack.readers.map(reader => ({
      ...reader, async read(args, signal, callId) {
        const row = grant.current;
        const text = await reader.read(args, signal, callId);
        if (row && grant.current === row && !signal.aborted) {
          row.reads++;
          if (typeof callId === 'string' && typeof text === 'string') {
            if (!callRecords.has(row.id)) callRecords.set(row.id, []);
            callRecords.get(row.id).push({ callId, tool: reader.name, bytes: Buffer.byteLength(text) });
          }
        }
        return text;
      },
    })) }));
    const run = createResponder(profile, source, ({ runId, usage }) => {
      const row = grant.current;
      if (active !== grant || controller.signal.aborted || row?.id !== runId) return;
      if (!row.total) row.total = { ...usage };
      else for (const key of Object.keys(usage)) {
        const a = row.total[key], b = usage[key];
        row.total[key] = a == null || b == null || !Number.isSafeInteger(a + b) ? null : a + b;
      }
      row.requests++;
    }, abilities, fold);
    const previous = grant.controller;
    // Session.drive still listens for revocation until the completed answer is consumed.
    if (grant.needsReconfigure && !grant.current) setImmediate(() => previous.abort());
    else previous?.abort();
    if (grant.memory !== memory) grant.memory?.revoke?.();
    if (profile !== grant.profile) grant.usage = null;
    Object.assign(grant, { profile, run, controller, note, memory, ink, continuations, callRecords,
      hasOptional: rawOptional.length > 0, needsReconfigure: false });
  }

  function reconfigure() {
    for (const grant of grants.values()) {
      if (grant.current) grant.needsReconfigure = true;
      else configure(grant, grant.profile);
    }
  }

  function activate(profile, prompt, resources, readers = [], saved) {
    const grant = { prompt, resources, readers, online: true, runs: new Set(), models: modelConfigs(profile.config, saved) };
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

  // No grant survives a restart. Clear the whole outbound prefix, including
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
    configure(active, active.profile, null, null);
    active.runs.clear();
    active.current = undefined;
    active.usage = null;
    notify();
  }

  function select(choice) {
    if (!active) return false;
    if (typeof choice === 'boolean') {
      active.online = choice;
    } else {
      if (!choice || typeof choice !== 'object' || Object.keys(choice).length !== 3) return false;
      const { provider, modelId, reasoningEffort } = choice;
      const grant = grants.get(provider);
      if (!grant) return false;
      const { config } = grant.profile;
      if (!grant.models.has(modelId)) return false;
      if (modelId !== config.modelId || reasoningEffort !== (config.reasoningEffort ?? null)) {
        const next = { ...grant.models.get(modelId) };
        if (reasoningEffort === null) delete next.reasoningEffort;
        else next.reasoningEffort = validateReasoningEffort(reasoningEffort);
        configure(grant, Object.freeze({ ...grant.profile, config: Object.freeze(next) }));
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
    const bound = { mode: 'online', revoked, execute: input => online(input, grant, run, revoked) };
    if (grant.continuations > 0) bound.continuations = grant.continuations;
    if (grant.ink) bound.ink = grant.ink;
    return bound;
  }

  async function online(input, grant, run, revoked) {
    revoked.throwIfAborted();
    if (run !== grant.run) throw new Error('FORBIDDEN');
    const { callRecords } = grant;

    // Offline turns can sit between two online turns. Never replay them on resume.
    grant.runs.add(input.runId);
    const row = grant.current = { id: input.runId, requests: 0, reads: 0 };
    const signal = AbortSignal.any([input.signal, revoked]);
    let answer;
    try {
      answer = await run({
        ...input, signal, history: { turns: input.history.turns.filter(turn => grant.runs.has(turn.runId)) },
        delta(chunk, mode) { if (!signal.aborted) input.delta(chunk, mode); },
      });
    } finally {
      if (active === grant && grant.current === row && row.total && !signal.aborted) {
        const latest = grant.note || grant.readers.length || grant.memory?.allowSearch || grant.hasOptional ? { ...row.total, requests: row.requests, reads: row.reads } :
          Object.values(row.total).some(n => n !== null) ? row.total : null;
        if (!isDeepStrictEqual(grant.usage, latest)) {
          grant.usage = latest;
          notify();
        }
      }
      callRecords.delete(row.id);
      if (grant.current === row) {
        grant.current = undefined;
        if (grant.needsReconfigure && !grant.controller.signal.aborted && grants.get(grant.profile.config.baseUrl) === grant) {
          configure(grant, grant.profile);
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
    const text = await title({ runId: input.runId, signal: grant.controller.signal,
      history: { turns: [input.history.turns[0]] }, delta() {} });
    return text.trim().split(/[\r\n]/, 1)[0];
  }

  function providers() {
    return Array.from(grants, ([provider, grant]) => ({ provider, modelIds: [...grant.models.keys()],
      efforts: Array.from(grant.models.values(), item => item.reasoningEffort ?? null) }));
  }

  return { bindRun, execute: input => bindRun().execute(input), suggestTitle, activate, select, revoke, revokeProvider,
    state, configs, providers, sources, setSource, forget, reconfigure,
    hasGrant: address => grants.has(address),
    get identity() { return active?.controller.signal; }, get config() { return active?.profile.config; } };
}
