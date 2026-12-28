import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createTopicModel } from '../desktop/topic-model.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';

const frame = (content, finish_reason) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { content }, finish_reason }],
}) + '\n\n';
const toolCall = (index, id, name, args) => ({
  index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});
const toolReply = (...tool_calls) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }],
}) + '\n\n';
const done = 'data: [DONE]\n\n';
const toolNames = req => req.tools.map(tool => tool.function.name).sort();
const lastToolReceipt = req => req.messages.filter(m => m.role === 'tool').at(-1);


async function loopback(t, reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    reply(res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const profile = modelId => createModelProfile({ baseUrl, modelId, contextWindow: 4096, maxTokens: 64 }, 'test-only');
  return { requests, profile };
}

function input(user) {
  const runId = randomUUID();
  return { runId, delta: () => {}, signal: AbortSignal.timeout(4000), history: { turns: [{ runId, user, status: 'pending' }] } };
}

import { urlFetch } from '../desktop/url-fetch.mjs';
import { Readable } from 'node:stream';

test('web_fetch loads on demand, confirms each URL before DNS, and pairs receipts', async t => {
  const url = 'https://example.org/page';
  const replies = [
    toolReply(toolCall(0, 'load', 'vability', { action: 'load', ref: 'url-fetch' })),
    toolReply(toolCall(0, 'first', 'web_fetch', { url })),
    toolReply(toolCall(0, 'second', 'web_fetch', { url })),
    frame('done', 'stop'),
  ];
  const { requests, profile } = await loopback(t, (res, i) => res.end(replies[i - 1] + done));
  const events = [];
  const reader = urlFetch({
    approve(href) { return events.push(href) === 2; },
    resolve(host) { events.push(host); return ['93.184.216.34']; },
    request(target) {
      events.push(target.href);
      return Object.assign(Readable.from([Buffer.from('<p>VISIBLE</p><script>SECRET</script>')]),
        { statusCode: 200, headers: { 'content-type': 'text/html' } });
    },
  });
  const topic = createTopicModel(() => {}, [{ id: 'url-fetch', version: '1', manual: reader.description, readers: [reader] }]);
  topic.activate(profile('one'), createPrompt({ system: 'stable' }));
  assert.equal(await topic.execute(input('read')), 'done');
  assert.deepEqual(toolNames(requests[0]), ['vability']);
  assert.deepEqual(toolNames(requests[1]), ['vability', 'web_fetch']);
  assert.deepEqual(events, [url, url, 'example.org', url]);
  const first = lastToolReceipt(requests[2]), second = lastToolReceipt(requests[3]);
  assert.equal(first.tool_call_id, 'first');
  assert.match(first.content, /declined/);
  assert.equal(second.tool_call_id, 'second');
  assert.match(second.content, /VISIBLE/);
  assert.doesNotMatch(second.content, /SECRET/);
});
