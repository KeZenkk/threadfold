import { createHmac, randomBytes } from 'node:crypto';

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;

// Streaming usage frames are snapshots, never billable increments. Missing is
// distinct from a reported zero. Do not infer cache writes from misses.
export function readUsage(raw) {
  const input = count(raw?.input_tokens ?? raw?.prompt_tokens);
  const output = count(raw?.output_tokens ?? raw?.completion_tokens);
  const details = raw?.input_tokens_details ?? raw?.prompt_tokens_details;
  const hit = raw?.prompt_cache_hit_tokens;
  const miss = raw?.prompt_cache_miss_tokens;
  const cached = details?.cached_tokens;
  let cacheRead = count(cached ?? hit);
  if (input === null || cacheRead > input ||
      (cached != null && hit != null && cached !== hit) ||
      (miss != null && (count(miss) === null || cacheRead !== input - miss))) cacheRead = null;
  const written = count(details?.cache_creation_tokens);
  const cacheWrite = input !== null && written !== null && written <= input ? written : null;
  return Object.freeze({ input, output, cacheRead, cacheWrite });
}

// One meter per fixed model/profile. Sessions share the responder, not baselines.
// Only complete messages count: never claim a token match inside a changed row.
export function createRequestMeter(report) {
  const previous = new WeakMap();
  const key = randomBytes(32);
  return (scope, runId, cuts = []) => {
    const requests = [];
    let request;
    let settled = false;
    return {
      request(body, foldedGroups, estimatedInputTokens, api, nativeStats) {
        const payload = JSON.parse(body);
        const messages = payload.input ?? payload.messages;
        const hashes = messages.map(row => createHmac('sha256', key).update(JSON.stringify(row)).digest('hex'));
        const prior = request?.hashes ?? previous.get(scope);
        let common = 0;
        if (prior) {
          while (common < hashes.length && hashes[common] === prior[common]) common++;
        }
        request = { hashes, common: prior ? common : null, usage: readUsage(null) };
        if (foldedGroups !== undefined) request.fold = { foldedGroups, requestBytes: Buffer.byteLength(body), estimatedInputTokens };
        if (['gemini','anthropic','chat','responses'].includes(api)) request.summary = { api, parts: 0 };
        if (nativeStats && (api === 'gemini' || api === 'anthropic')) request.nativeStats = nativeStats;
        requests.push(request);
      },
      summaryPart() { if (request?.summary) request.summary.parts++; },
      retry() { request.attempts = (request.attempts ?? 1) + 1; },
      event(chunk) {
        if (request && chunk?.usage != null) request.usage = readUsage(chunk.usage);
      },
      finish(outcome) {
        if (settled || !request) return;
        settled = true;
        // Only the first hop can become a cross-run baseline.
        if (outcome === 'completed' && scope) previous.set(scope, requests[0].hashes);
        for (const [index, { hashes, common, usage, fold }] of requests.entries()) {
          const sample = { runId, outcome, hop: index + 1, messages: hashes.length, commonMessages: common, usage, ...fold };
          const {summary, nativeStats} = requests[index];
          if (summary) {
            const values = {...summary};
            if (nativeStats) {
              values.requested = nativeStats.requested === true;
              values.received = count(nativeStats.received);
              if (summary.api === 'gemini') values.thoughtTokens = count(nativeStats.thoughtTokens);
            }
            sample.summary = Object.freeze(values);
          }
          if (requests[index].attempts) sample.attempts = requests[index].attempts;
          if (index === 0 && cuts.length) {
            sample.cuts = Object.freeze(cuts.map(({ source, bytes, reason }) => Object.freeze({ source, bytes, reason })));
          }
          Object.freeze(sample);
          try { Promise.resolve(report(sample)).catch(() => {}); } catch { /* optional observer */ }
        }
      },
    };
  };
}

const pct = (read, input) => Math.max(0, Math.min(100, Math.round((read / input) * 1000) / 10));

// Tracks upstream cache usage across the last `limit` dispatched requests for
// one (agent, topic, model) binding. Missing reports stay null (never 0) and
// are excluded from samples and token-weighted percent. Never uses prefix
// similarity or synthetic Pi cache values.
export function createCacheStats(limit = 10) {
  const max = Number.isSafeInteger(limit) && limit > 0 ? limit : 10;
  const entries = [];
  let pending = null;

  function normalize(usage) {
    const input = count(usage?.input);
    const read = input !== null && count(usage?.cacheRead) !== null && usage.cacheRead <= input ? usage.cacheRead : null;
    const write = input !== null && count(usage?.cacheWrite) !== null && usage.cacheWrite <= input ? usage.cacheWrite : null;
    return { input, read, write };
  }

  function pushEntry(usage) {
    entries.push(normalize(usage));
    if (entries.length > max) entries.splice(0, entries.length - max);
  }

  function snapshot() {
    let sumRead = 0;
    let sumInput = 0;
    const samples = [];
    for (const item of entries) {
      if (item.input !== null && item.input > 0 && item.read !== null) {
        sumRead += item.read;
        sumInput += item.input;
        samples.push(pct(item.read, item.input));
      }
    }
    const last = entries.at(-1) ?? null;
    const lastPercent = last && last.input !== null && last.input > 0 && last.read !== null
      ? pct(last.read, last.input)
      : null;
    const percent = sumInput > 0 ? pct(sumRead, sumInput) : null;
    return Object.freeze({
      percent,
      lastPercent,
      read: last ? last.read : null,
      input: last ? last.input : null,
      write: last ? last.write : null,
      samples: Object.freeze(samples),
    });
  }

  return {
    begin() {
      if (pending && !pending.committed) pushEntry(pending.usage);
      pending = { usage: null, committed: false };
    },
    record(usage) {
      if (!pending) pending = { usage: null, committed: false };
      // Streaming usage frames are snapshots: replace, never accumulate.
      pending.usage = usage ? { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite } : null;
      const entry = normalize(pending.usage);
      if (pending.committed) {
        entries[entries.length - 1] = entry;
      } else {
        entries.push(entry);
        if (entries.length > max) entries.splice(0, entries.length - max);
        pending.committed = true;
      }
      return snapshot();
    },
    finish() {
      if (!pending) return snapshot();
      if (!pending.committed) pushEntry(pending.usage);
      pending = null;
      return snapshot();
    },
    stats: snapshot,
    clear() {
      entries.length = 0;
      pending = null;
    },
  };
}
