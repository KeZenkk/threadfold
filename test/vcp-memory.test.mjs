import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createVcpMemory } from '../runtime/vcp-memory.mjs';

const diary = '合成日记';
const token = 'fixture-read-only';
const hit = text => ({ diary, text, file: 'private.md', score: 1 });
const signal = () => new AbortController().signal;

async function serve(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const part of req) raw += part;
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
    res.setHeader('content-type', 'application/json; charset=utf-8');
    respond(res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const source = createVcpMemory({ port, diary, token });
  t.after(() => { source.revoke(); server.close(); server.closeAllConnections(); });
  return { ...source, port, server, requests };
}

test('only the fixed local endpoint and a single plain diary are configurable', () => {
  const input = { port: 3333, diary, token };
  for (const invalid of [null, {}, ...[0, -1, '80', 1.5, 65536].map(port => ({ ...input, port })),
    ...['', 'a,b', 'a|b', 'a，b', ' a', '..', 'a/b', 'a\nb', 'a'.repeat(129)].map(diary => ({ ...input, diary })),
    ...['', 'x y', 'a\r\nb', '字', 'a'.repeat(4097)].map(token => ({ ...input, token })),
    new Proxy(input, {}), { ...input, get token() { throw Error('must not run'); } },
    { ...input, url: 'http://example.invalid' }]) {
    assert.throws(() => createVcpMemory(invalid), { message: 'INVALID_SOURCE' });
  }
});

test('current question only, direct text only, bounded UTF-8, empty and oversized inputs', async t => {
  const { recall, requests, port } = await serve(t, (res, i) => {
    const direct = i === 1 ? [hit('value {{Time}}'), hit('two'), hit('three'), hit('four')]
      : i === 2 ? [hit('鲸'.repeat(3000))] : [];
    res.end(JSON.stringify({ direct, associated: [], association: null }));
  });
  const status = { name: diary, port, hits: null, unavailable: false };
  assert.deepEqual(recall.status(), status);
  assert.equal(await recall('  原文  ', signal()), 'value {{Time}}\ntwo\nthree');
  assert.deepEqual(requests, [{ method: 'POST', url: '/v1/memory/search', auth: 'Bearer ' + token,
    body: { query: '  原文  ', diaries: [diary], k: 3, associate: false } }]);
  assert.deepEqual(recall.status(), { ...status, hits: 3 });
  const large = await recall('limit', signal());
  assert.match(large, /^鲸+$/);
  assert.ok(Buffer.byteLength(large) <= 8192);
  assert.equal(await recall('nothing', signal()), '');
  assert.deepEqual(recall.status(), { ...status, hits: 0 });
  assert.equal(await recall('x'.repeat(65536), signal()), '');
  assert.deepEqual(recall.status(), { ...status, unavailable: true });
  assert.equal(requests.length, 3);
});

test('rejects redirects, authorization failures, malformed and oversized replies without diagnostics', async t => {
  const cases = [
    [res => res.writeHead(307, { location: '/other' }).end(), 'PROMPT_UNAVAILABLE'],
    ...[401, 403].map(status => [res => res.writeHead(status).end('private'), 'FORBIDDEN']),
    [res => res.end(JSON.stringify({ direct: [hit('valid'), { diary: 'other', text: 'private' }] })), 'FORBIDDEN'],
    [res => res.end('private'), 'PROMPT_UNAVAILABLE'],
    [res => res.end(JSON.stringify({ direct: [{ text: 'private' }] })), 'FORBIDDEN'],
    [res => res.end(JSON.stringify({ direct: [hit(123)] })), 'PROMPT_UNAVAILABLE'],
    [res => res.end(JSON.stringify({ error: 'private', direct: [] })), 'PROMPT_UNAVAILABLE'],
    [res => res.writeHead(200, { 'content-type': 'text/plain' }).end('{"direct":[]}'), 'PROMPT_UNAVAILABLE'],
    [res => { res.write('{"direct":[],"value":"'); res.end('x'.repeat(262144) + '"}'); }, 'PROMPT_UNAVAILABLE'],
  ];
  const { recall, requests } = await serve(t, (res, i) => cases[i - 1][0](res));
  for (const [index, [, message]] of cases.entries()) {
    await assert.rejects(recall('question', signal()), { message });
    assert.equal(requests.length, index + 1);
    assert.equal(recall.status().hits, null);
  }
});

test('503 and connection refusal skip optional recall explicitly without retry', async t => {
  const { server, recall, requests } = await serve(t, res => res.writeHead(503).end('private'));
  assert.equal(await recall('question', signal()), '');
  assert.equal(recall.status().unavailable, true);
  assert.equal(requests.length, 1);
  server.close();
  await once(server, 'close');
  assert.equal(await recall('question', signal()), '');
  assert.equal(recall.status().unavailable, true);
});

test('a stalled response degrades once, a later call can recover', { timeout: 3000 }, async t => {
  const ready = Promise.withResolvers();
  const { recall, requests } = await serve(t, (res, i) => {
    if (i === 1) { res.write('{"direct":'); ready.resolve(res); }
    else res.end(JSON.stringify({ direct: [hit('recovered')] }));
  });
  const timer = new AbortController();
  const mock = t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 5000);
    return timer.signal;
  });
  const pending = recall('question', signal());
  const response = await ready.promise;
  timer.abort();
  mock.mock.restore();
  assert.equal(await pending, '');
  assert.equal(recall.status().unavailable, true);
  response.end(JSON.stringify([hit('late')]) + '}');
  assert.equal(await recall('another', signal()), 'recovered');
  assert.equal(recall.status().unavailable, false);
  assert.equal(requests.length, 2);
});

for (const reason of ['ABORTED', 'FORBIDDEN']) {
  test('caller cancellation and lifetime revocation discard late bytes: ' + reason, { timeout: 3000 }, async t => {
    const ready = Promise.withResolvers();
    const { recall, revoke, requests } = await serve(t, res => { res.write('{"direct":'); ready.resolve(res); });
    const caller = new AbortController();
    const pending = recall('request', caller.signal);
    const response = await ready.promise;
    if (reason === 'ABORTED') caller.abort('private');
    else { revoke(); revoke(); }
    await assert.rejects(pending, { message: reason });
    response.end(JSON.stringify([hit('late')]) + '}');
    await assert.rejects(recall('again', caller.signal), { message: reason });
    assert.equal(requests.length, 1);
    assert.equal(recall.status().hits, null);
  });
}
