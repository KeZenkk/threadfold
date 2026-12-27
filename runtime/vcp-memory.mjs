import { types } from 'node:util';

const fail = code => { throw new Error(code); };
const unavailable = () => fail('PROMPT_UNAVAILABLE');
const responseLimit = 256 * 1024;

async function readDirect(response, diary) {
  if (response.status === 401 || response.status === 403) fail('FORBIDDEN');
  if (response.status !== 200 || !response.body ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') ||
      Number(response.headers.get('content-length')) > responseLimit) unavailable();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, json = '';
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > responseLimit) unavailable();
    json += decoder.decode(chunk, { stream: true });
  }
  const result = JSON.parse(json + decoder.decode());
  if (!Array.isArray(result?.direct) || result.error || result.success === false) unavailable();
  const texts = [];
  let remaining = 8192;
  for (const row of result.direct) {
    if (row?.diary !== diary) fail('FORBIDDEN');
    if (typeof row.text !== 'string' || !row.text.isWellFormed() || !row.text.trim()) unavailable();
    if (texts.length === 3 || remaining <= 0) continue;
    // encodeInto never splits a UTF-8 sequence. Count the newline between hits.
    const buffer = Buffer.alloc(remaining);
    const { written } = new TextEncoder().encodeInto(row.text, buffer);
    if (written) texts.push(buffer.toString('utf8', 0, written));
    remaining -= written + 1;
  }
  return texts;
}

// Bound only by the trusted main process. Never inherit a model key or send history.
export function createVcpMemory(config) {
  const invalid = () => fail('INVALID_SOURCE');
  if (!config || typeof config !== 'object' || types.isProxy(config) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(config)) || Reflect.ownKeys(config).length !== 3) invalid();
  for (const key of ['port', 'diary', 'token']) {
    if (!Object.hasOwn(Object.getOwnPropertyDescriptor(config, key) ?? {}, 'value')) invalid();
  }
  const { port, diary } = config;
  let token = config.token;
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof diary !== 'string' || !diary.length || diary.length > 128 || !diary.isWellFormed() ||
      diary.trim() !== diary || /^[.]{1,2}$|[,，|/\\\p{Cc}\p{Cf}]/u.test(diary) ||
      typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token)) invalid();

  const url = 'http://127.0.0.1:' + port + '/v1/memory/search';
  const lifetime = new AbortController();
  let hits = null, skipped = false;
  async function recall(user, signal) {
    if (lifetime.signal.aborted) fail('FORBIDDEN');
    if (signal.aborted) fail('ABORTED');
    hits = null;
    skipped = false;
    if (typeof user !== 'string' || !user.trim()) unavailable();
    const body = user.length <= 65536 && JSON.stringify({ query: user, diaries: [diary], k: 3, associate: false });
    if (!body || Buffer.byteLength(body) > 65536) { skipped = true; return ''; }
    const timeout = AbortSignal.timeout(5000);
    const bound = AbortSignal.any([signal, lifetime.signal, timeout]);
    let response;
    try {
      response = await fetch(url, {
        method: 'POST', body, signal: bound, redirect: 'manual', credentials: 'omit',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      });
      bound.throwIfAborted();
      if (response.status === 503) { skipped = true; return ''; }
      const texts = await readDirect(response, diary);
      bound.throwIfAborted();
      hits = texts.length;
      return texts.join('\n');
    } catch (error) {
      if (lifetime.signal.aborted || error?.message === 'FORBIDDEN') fail('FORBIDDEN');
      if (signal.aborted) fail('ABORTED');
      if (timeout.aborted || (!response && ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error?.cause?.code))) {
        skipped = true;
        return '';
      }
      unavailable();
    } finally {
      if (response?.body && !response.bodyUsed) response.body.cancel().catch(() => {});
    }
  }
  recall.status = () => ({ name: diary, port, hits, unavailable: skipped });
  function revoke() {
    token = undefined;
    hits = null;
    lifetime.abort();
  }
  return Object.freeze({ recall, revoke });
}
