import { lightMemo } from './lightmemo.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createResponder, respond } from '../runtime/agent.mjs';

export function createTopicModel(publish) {
  let active = null;

  function state() {
    return { modelId: active?.profile.config.modelId ?? null, online: !!active?.online, usage: active?.usage ?? null };
  }

  function notify() {
    try { publish(state()); } catch { /* A disposed window cannot undo a grant change. */ }
  }

  function replace(next) {
    const previous = active;
    active = next;
    if (previous) {
      previous.controller.abort();
      previous.memory?.revoke?.();
      previous.profile.revoke();
      previous.resources?.revoke();
    }
    notify();
  }

  // Rebind on permission changes, never per turn: each responder owns its prefix meter.
  function bind(grant, note, memory) {
    const controller = new AbortController();
    const prompt = grant.prompt;
    const source = memory ? {
      signal: prompt?.signal,
      async snapshot(signal, user) {
        const base = await prompt?.snapshot(signal);
        signal.throwIfAborted();
        prompt?.signal?.throwIfAborted();
        const optional = await memory.recall(user, signal);
        signal.throwIfAborted();
        if (typeof optional !== 'string') throw new Error('PROMPT_UNAVAILABLE');
        return { ...base, optional };
      },
    } : prompt;
    const abilities = note ? [{ id: 'note', version: '1', loaded: true, manual: note.reader.description,
      readers: [{ ...note.reader, read(args, signal) {
        const text = note.reader.read(args, signal);
        grant.current.reads++;
        return text;
      } }],
    }] : [];
    if (memory?.allowSearch === true) abilities.push(lightMemo(memory, controller.signal, () => grant.current));
    const run = createResponder(grant.profile, source, ({ runId, usage }) => {
      const row = grant.current;
      if (active !== grant || controller.signal.aborted || row?.id !== runId) return;
      if (!row.total) row.total = { ...usage };
      else for (const key of Object.keys(usage)) {
        const a = row.total[key], b = usage[key];
        row.total[key] = a == null || b == null || !Number.isSafeInteger(a + b) ? null : a + b;
      }
      row.requests++;
    }, abilities);
    grant.controller?.abort();
    if (grant.memory !== memory) grant.memory?.revoke?.();
    Object.assign(grant, { controller, run, note, memory });
  }

  function activate(profile, prompt, resources) {
    const grant = { profile, prompt, resources, usage: null, online: true, runs: new Set() };
    bind(grant);
    replace(grant);
  }

  function sources() {
    return { tools: active?.note?.name ?? null, memory: active?.memory?.recall.status() ?? null };
  }

  function setSource(signal, kind, value) {
    if (!active || signal !== active.controller.signal || signal.aborted) throw new Error('FORBIDDEN');
    if (kind === 'tools') bind(active, value, active.memory);
    else if (kind === 'memory') bind(active, active.note, value);
    else throw new Error('INVALID_SOURCE');
  }

  // No grant survives a restart. Clear the whole outbound prefix, including
  // answers that might quote an earlier source or depend on such a quote.
  function forget(signal) {
    if (!active || signal !== active.controller.signal || signal.aborted) throw new Error('FORBIDDEN');
    bind(active);
    active.runs.clear();
    active.current = undefined;
    active.usage = null;
    notify();
  }

  function select(online) {
    active.online = online;
    notify();
  }

  function revoke() {
    if (active) replace(null);
  }

  function bindRun() {
    const grant = active;
    if (!grant?.online) return { mode: 'offline', execute: respond };
    // Source changes mutate the grant in place. Pin this generation before begin.
    const { run, controller: { signal: revoked } } = grant;
    return { mode: 'online', revoked, execute: input => online(input, grant, run, revoked) };
  }

  async function online(input, grant, run, revoked) {
    revoked.throwIfAborted();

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
        const latest = grant.note ? { ...row.total, requests: row.requests, reads: row.reads } :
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

  return { bindRun, execute: input => bindRun().execute(input), activate, select, revoke, state, sources, setSource, forget,
    get identity() { return active?.controller.signal; }, get config() { return active?.profile.config; } };
}
