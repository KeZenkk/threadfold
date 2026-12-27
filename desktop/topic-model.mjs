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
      previous.profile.revoke();
      previous.resources?.revoke();
    }
    notify();
  }

  function activate(profile, prompt, resources) {
    const grant = { profile, resources, controller: new AbortController(), usage: null, online: true, runs: new Set() };
    grant.run = createResponder(profile, prompt, ({ runId, usage }) => {
      if (active !== grant || grant.runId !== runId) return;
      // The meter distinguishes reported zero from missing counts.
      const latest = Object.values(usage).some(n => n !== null) ? usage : null;
      if (isDeepStrictEqual(grant.usage, latest)) return;
      grant.usage = latest;
      notify();
    });
    replace(grant);
  }

  function select(online) {
    active.online = online;
    notify();
  }

  function revoke() {
    if (active) replace(null);
  }

  async function execute(input) {
    const grant = active;
    if (!grant?.online) return respond(input);

    // Offline turns can sit between two online turns. Never replay them on resume.
    grant.runs.add(input.runId);
    grant.runId = input.runId;
    const signal = AbortSignal.any([input.signal, grant.controller.signal]);
    const answer = await grant.run({
      ...input, signal, history: { turns: input.history.turns.filter(turn => grant.runs.has(turn.runId)) },
      delta(chunk) { if (!signal.aborted) input.delta(chunk); },
    });
    signal.throwIfAborted();
    return answer;
  }

  return { execute, activate, select, revoke, state, get config() { return active?.profile.config; } };
}
