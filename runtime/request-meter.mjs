import { createHmac, randomBytes } from 'node:crypto';

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;

// Streaming usage frames are snapshots, never billable increments. Missing is
// distinct from a reported zero. Do not infer cache writes from misses.
export function readUsage(raw) {
  const input = count(raw?.prompt_tokens);
  const output = count(raw?.completion_tokens);
  const details = raw?.prompt_tokens_details;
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
  return (scope, runId) => {
    let request;
    let usage = readUsage(null);
    let settled = false;
    return {
      request(body) {
        const { messages } = JSON.parse(body);
        const hashes = messages.map(row => createHmac('sha256', key).update(JSON.stringify(row)).digest('hex'));
        const prior = previous.get(scope);
        let common = 0;
        if (prior) {
          while (common < hashes.length && hashes[common] === prior[common]) common++;
        }
        request = { hashes, common: prior ? common : null };
      },
      event(chunk) {
        if (chunk?.usage != null) usage = readUsage(chunk.usage);
      },
      finish(outcome) {
        if (settled || !request) return;
        settled = true;
        const { hashes, common } = request;
        if (outcome === 'completed' && scope) previous.set(scope, hashes);
        const sample = Object.freeze({ runId, outcome, messages: hashes.length, commonMessages: common, usage });
        // A diagnostic consumer must never delay settlement or fail the run.
        try { Promise.resolve(report(sample)).catch(() => {}); } catch { /* optional observer */ }
      },
    };
  };
}
