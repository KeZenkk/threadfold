import test from 'node:test';
import assert from 'node:assert/strict';
import { createTopicModel } from '../desktop/topic-model.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';
import { done, frame, input, lastToolReceipt, loopback, toolCall, toolNames, toolReply } from './fixtures/topic-loop.mjs';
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
