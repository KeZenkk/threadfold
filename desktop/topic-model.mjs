import { modelConfigs } from './model-catalog.mjs';
import { isDeepStrictEqual } from 'node:util';
import { validateReasoningEffort } from '../runtime/model-profile.mjs';
import { createResponder, respond } from '../runtime/agent.mjs';

export function createTopicModel(publish) {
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
        const hits = memory.recall(user, signal);
        return { ...base, tail: [base?.tail, hits].filter(Boolean).join('\n') };
      },
    } : prompt;
    const readers = note ? [...grant.readers, note.reader] : grant.readers;
    const run = createResponder(profile, source, ({ runId, usage }) => {
      const row = grant.current;
      if (active !== grant || controller.signal.aborted || row?.id !== runId) return;
      if (!row.total) row.total = { ...usage };
      else for (const key of Object.keys(usage)) {
        const a = row.total[key], b = usage[key];
        row.total[key] = a == null || b == null || !Number.isSafeInteger(a + b) ? null : a + b;
      }
      row.requests++;
    }, readers.map(reader => ({ ...reader, async read(args, signal) {
      const row = grant.current;
      const text = await reader.read(args, signal);
      row.reads++;
      return text;
    } })));
    grant.controller?.abort();
    if (profile !== grant.profile) grant.usage = null;
    Object.assign(grant, { profile, run, controller, note, memory });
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
    return { tools: active?.note?.name ?? null, memory: active?.memory?.recall.status() ?? null };
  }

  function setSource(signal, kind, value) {
    if (!active || signal !== active.controller.signal || signal.aborted) throw new Error('FORBIDDEN');
    if (kind === 'tools') configure(active, active.profile, value);
    else if (kind === 'memory') configure(active, active.profile, active.note, value);
    else throw new Error('INVALID_SOURCE');
  }

  function select(choice) {
    if (!active) return false;
    if (choice === false) {
      active.online = false;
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
        configure(grant, { ...grant.profile, config: Object.freeze(next) });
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

  async function execute(input) {
    const grant = active;
    if (!grant?.online) return respond(input);

    // Offline turns can sit between two online turns. Never replay them on resume.
    grant.runs.add(input.runId);
    const row = grant.current = { id: input.runId, requests: 0, reads: 0 };
    const signal = AbortSignal.any([input.signal, grant.controller.signal]);
    let answer;
    try {
      answer = await grant.run({
        ...input, signal, history: { turns: input.history.turns.filter(turn => grant.runs.has(turn.runId)) },
        delta(chunk) { if (!signal.aborted) input.delta(chunk); },
      });
    } finally {
      if (active === grant && grant.current === row && row.total && !signal.aborted) {
        const latest = grant.note || grant.readers.length ? { ...row.total, requests: row.requests, reads: row.reads } :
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
    const text = await title({ runId: input.runId, signal: grant.controller.signal,
      history: { turns: [input.history.turns[0]] }, delta() {} });
    return text.trim().split(/[\r\n]/, 1)[0];
  }

  function providers() {
    return Array.from(grants, ([provider, grant]) => ({ provider, modelIds: [...grant.models.keys()],
      efforts: Array.from(grant.models.values(), item => item.reasoningEffort ?? null) }));
  }

  return { execute, suggestTitle, activate, select, revoke, revokeProvider, state, configs, providers, sources, setSource,
    hasGrant: address => grants.has(address),
    get identity() { return active?.controller.signal; }, get config() { return active?.profile.config; } };
}
