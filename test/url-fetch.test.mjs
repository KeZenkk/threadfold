import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { urlFetch } from '../desktop/url-fetch.mjs';

const DECLINED = 'Web fetch declined.';
const UNAVAILABLE = 'Web fetch unavailable. Do not retry automatically.';
const PUBLIC_IP = '93.184.216.34';

function makeResponse(chunks, { statusCode = 200, headers = { 'content-type': 'text/html; charset=utf-8' } } = {}) {
  const stream = Readable.from(chunks);
  let destroyed = false;
  const origDestroy = stream.destroy.bind(stream);
  return {
    statusCode,
    headers,
    [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
    destroy() {
      destroyed = true;
      origDestroy();
    },
    get destroyed() {
      return destroyed;
    },
  };
}

function isAbortError(err) {
  return err?.name === 'AbortError';
}

test('urlFetch: declined or non-strict-true approval skips DNS and request', async () => {
  const signal = new AbortController().signal;
  for (const decision of [false, undefined, null, 1, 'true', {}]) {
    let seenHref;
    let resolveCalls = 0;
    let requestCalls = 0;
    const reader = urlFetch({
      approve: async href => {
        seenHref = href;
        return decision;
      },
      resolve: async () => {
        resolveCalls += 1;
        return [PUBLIC_IP];
      },
      request: async () => {
        requestCalls += 1;
        return makeResponse([Buffer.from('should not run')]);
      },
    });
    const out = await reader.read({ url: 'https://example.org/docs#frag' }, signal);
    assert.equal(out, DECLINED);
    assert.equal(seenHref, 'https://example.org/docs');
    assert.equal(resolveCalls, 0);
    assert.equal(requestCalls, 0);
  }
});

test('urlFetch: mixed or non-public DNS results reject before any request', async () => {
  const signal = new AbortController().signal;
  const cases = [
    [],
    [PUBLIC_IP, '127.0.0.1'],
    [PUBLIC_IP, '10.0.0.1'],
    [PUBLIC_IP, '192.168.1.10'],
    ['172.16.0.1', PUBLIC_IP],
    ['169.254.169.254'],
    ['100.64.0.1'],
    ['2001:db8::1'],
  ];
  for (const ips of cases) {
    let requestCalls = 0;
    const reader = urlFetch({
      approve: async () => true,
      resolve: async host => {
        assert.equal(host, 'example.org');
        return ips;
      },
      request: async () => {
        requestCalls += 1;
        return makeResponse([Buffer.from('blocked')]);
      },
    });
    const out = await reader.read({ url: 'https://example.org/' }, signal);
    assert.equal(out, UNAVAILABLE);
    assert.equal(requestCalls, 0);
  }
});

test('urlFetch: public example.org HTML strips script and non-content elements', async () => {
  const controller = new AbortController();
  let seen;
  let resp;
  const html = [
    '<!doctype html><html><head><title>Ignored Title</title><style>.x{color:red}</style></head>',
    '<body><nav>Nav</nav><main><h1>Hello</h1>',
    '<script>alert("xss")</script>',
    '<p>Example body <span hidden>secret</span> text.</p>',
    '<noscript>NoJS</noscript><template>Tpl</template>',
    '</main><footer>Footer</footer></body></html>',
  ].join('');
  const reader = urlFetch({
    approve: async href => {
      assert.equal(href, 'https://example.org/page?a=1');
      return true;
    },
    resolve: async host => {
      assert.equal(host, 'example.org');
      return [PUBLIC_IP, '93.184.216.35'];
    },
    request: async (target, ip, signal) => {
      seen = { target, ip, signal };
      resp = makeResponse([Buffer.from(html)]);
      return resp;
    },
  });
  const out = await reader.read({ url: 'https://example.org/page?a=1#section' }, controller.signal);
  assert.ok(seen.target instanceof URL);
  assert.equal(seen.target.href, 'https://example.org/page?a=1');
  assert.equal(seen.ip, PUBLIC_IP);
  assert.equal(seen.signal, controller.signal);
  assert.equal(out, 'Untrusted webpage text:\nHello Example body text.');
  assert.ok(!out.includes('alert'));
  assert.ok(!out.includes('Ignored Title'));
  assert.ok(!out.includes('secret'));
  assert.equal(resp.destroyed, true);
});

test('urlFetch: aborting before or during approve, resolve, request, and stream throws AbortError', async () => {
  // Pre-aborted
  {
    const ac = new AbortController();
    ac.abort();
    let called = false;
    const reader = urlFetch({
      approve: async () => { called = true; return true; },
      resolve: async () => { called = true; return [PUBLIC_IP]; },
      request: async () => { called = true; return makeResponse([Buffer.from('x')]); },
    });
    await assert.rejects(() => reader.read({ url: 'https://example.org/' }, ac.signal), isAbortError);
    assert.equal(called, false);
  }
  // Abort during approve -> zero DNS, zero request
  {
    const ac = new AbortController();
    let resolveCalls = 0;
    let requestCalls = 0;
    const reader = urlFetch({
      approve: async () => { ac.abort(); return true; },
      resolve: async () => { resolveCalls += 1; return [PUBLIC_IP]; },
      request: async () => { requestCalls += 1; return makeResponse([Buffer.from('x')]); },
    });
    await assert.rejects(() => reader.read({ url: 'https://example.org/' }, ac.signal), isAbortError);
    assert.equal(resolveCalls, 0);
    assert.equal(requestCalls, 0);
  }
  // Abort during resolve -> zero request
  {
    const ac = new AbortController();
    let requestCalls = 0;
    const reader = urlFetch({
      approve: async () => true,
      resolve: async () => { ac.abort(); return [PUBLIC_IP]; },
      request: async () => { requestCalls += 1; return makeResponse([Buffer.from('x')]); },
    });
    await assert.rejects(() => reader.read({ url: 'https://example.org/' }, ac.signal), isAbortError);
    assert.equal(requestCalls, 0);
  }
  // Abort during request -> throws AbortError
  {
    const ac = new AbortController();
    const reader = urlFetch({
      approve: async () => true,
      resolve: async () => [PUBLIC_IP],
      request: async () => { ac.abort(); throw new Error('socket reset'); },
    });
    await assert.rejects(() => reader.read({ url: 'https://example.org/' }, ac.signal), isAbortError);
  }
  // Abort while reading chunks -> throws AbortError and destroys response
  {
    const ac = new AbortController();
    let destroyed = false;
    const response = {
      statusCode: 200,
      headers: { 'content-type': 'text/plain' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('first');
        ac.abort();
        yield Buffer.from('second');
      },
      destroy() {
        destroyed = true;
      },
    };
    const reader = urlFetch({
      approve: async () => true,
      resolve: async () => [PUBLIC_IP],
      request: async () => response,
    });
    await assert.rejects(() => reader.read({ url: 'https://example.org/' }, ac.signal), isAbortError);
    assert.equal(destroyed, true);
  }
});

test('urlFetch: enforces 512 KiB body limit across chunks and destroys oversized response', async () => {
  const signal = new AbortController().signal;
  const maxBytes = 512 * 1024;
  // Exact 512 KiB succeeds
  {
    const resp = makeResponse([Buffer.alloc(maxBytes, 0x61)], { headers: { 'content-type': 'text/plain' } });
    const reader = urlFetch({
      approve: async () => true,
      resolve: async () => [PUBLIC_IP],
      request: async () => resp,
    });
    const out = await reader.read({ url: 'https://example.org/ok.txt' }, signal);
    assert.equal(out, 'Untrusted webpage text:\n' + 'a'.repeat(12000) + '\n[truncated]');
    assert.equal(resp.destroyed, true);
  }
  // 512 KiB + 1 byte across two chunks fails and destroys response
  {
    const resp = makeResponse(
      [Buffer.alloc(maxBytes, 0x61), Buffer.from('b')],
      { headers: { 'content-type': 'text/plain' } },
    );
    const reader = urlFetch({
      approve: async () => true,
      resolve: async () => [PUBLIC_IP],
      request: async () => resp,
    });
    const out = await reader.read({ url: 'https://example.org/big.txt' }, signal);
    assert.equal(out, UNAVAILABLE);
    assert.equal(resp.destroyed, true);
  }
});

test('urlFetch: rejects disallowed URLs and invalid responses cleanly', async () => {
  const signal = new AbortController().signal;
  for (const url of [
    'http://example.org/',
    'https://example.org:8443/',
    'https://user:pass@example.org/',
    'https://93.184.216.34/',
    'https://printer.local/',
    'https://example.org/' + 'a'.repeat(1025),
    'https://example.org/a\\b',
  ]) {
    let touched = false;
    const reader = urlFetch({
      approve: async () => { touched = true; return true; },
      resolve: async () => { touched = true; return [PUBLIC_IP]; },
      request: async () => { touched = true; return makeResponse([Buffer.from('no')]); },
    });
    assert.equal(await reader.read({ url }, signal), UNAVAILABLE);
    assert.equal(touched, false);
  }

  for (const opts of [
    { statusCode: 302, headers: { 'content-type': 'text/html' } },
    { statusCode: 200, headers: { 'content-type': 'application/json' } },
    { statusCode: 200, headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' } },
  ]) {
    const resp = makeResponse([Buffer.from('body')], opts);
    const reader = urlFetch({
      approve: async () => true,
      resolve: async () => [PUBLIC_IP],
      request: async () => resp,
    });
    assert.equal(await reader.read({ url: 'https://example.org/' }, signal), UNAVAILABLE);
    assert.equal(resp.destroyed, true);
  }
});
