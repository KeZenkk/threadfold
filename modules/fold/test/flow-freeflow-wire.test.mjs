import test from 'node:test';
import a from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { stagePort } from '../flow/stage.mjs';
import { adaptive } from '../runtime/adaptive.mjs';
import { openRequest, requestPolicy } from '../runtime/request-adapter.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
async function active(t) {
  let tick,
    tool,
    time = 0;
  const p = stagePort({
    now: () => time,
    schedule(f, ms) {
      tick = () => {
        time += ms;
        return f();
      };
    },
    clear() {},
    wake(k, next, s, bind) {
      tool = bind('auto');
    },
  });
  t.after(() => p.close());
  await p.enable('x', 'first').execute('a', { action: 'start', next: 'check' });
  p.settle('x', { id: 'first', phase: 'completed' });
  await tick();
  return {
    tool,
    p,
    inspect: () => p.inspect('x'),
    end: (phase = 'completed', failure) => p.settle('x', { id: 'auto', phase, failure }),
  };
}
test('five real 503 responses total, no outer replay', { timeout: 30000 }, async (t) => {
  let requests = 0;
  const srv = createServer((req, res) => {
    requests++;
    req.resume();
    res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"code":"busy"}}');
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => {
    srv.close();
    srv.closeAllConnections();
  });
  const r = await active(t);
  const w = adaptive(r.tool).wire;
  const baseUrl = `http://127.0.0.1:${srv.address().port}/v1`;
  const profile = {
    ...createModelProfile({ baseUrl, modelId: 'demo', contextWindow: 4096, maxTokens: 64 }, 'test-only'),
    desktop: true,
    transport: { ...requestPolicy(), retryTransient: true },
  };
  let code;
  const response = openRequest({
    profile,
    signal: AbortSignal.timeout(25000),
    wire: { body: '{}', stream: true },
    flowWire: w,
    beforeSend() {},
    delivered() {},
    onFailure(c) {
      code ??= c;
    },
  });
  await a.rejects(response.text());
  r.end('failed', code);
  a.equal(code, 'HTTP_503');
  a.equal(requests, 5);
  a.equal(r.inspect().state, 'paused');
  a.equal(r.inspect().errors, 5);
});
test('ten failed tools are not network failures; unknown host proof requires reconciliation', async (t) => {
  const r = await active(t),
    ad = adaptive(r.tool);
  const batch = () => ({ calls: [{ id: 'x', hostName: 'project_forge' }], results: [{ isError: true }] });
  for (let i = 0; i < 10; i++) ad.batch(batch(), () => ({ state: 'failed' }));
  a.equal(r.inspect().errors, 0);
  a.equal(r.inspect().state, 'running');
  ad.batch(batch(), () => ({ state: 'unknown' }));
  r.end('failed', 'TIMEOUT');
  a.equal(r.inspect().reason, 'reconcile');
  a.equal(r.inspect().state, 'paused');
});
test('status is bounded and never interpolates the plan', async (t) => {
  const r = await active(t);
  const wire = JSON.stringify({ instructions: 'fixture', input: [] });
  const ad = adaptive(r.tool);
  a.equal(ad.project(wire, 1, []), wire);
  const projected = ad.project(wire, 9000, []);
  a.match(projected, /定时唤醒/);
  a.doesNotMatch(projected, /check/);
  a.deepEqual(JSON.parse(projected).input, []);
});
