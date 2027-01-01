import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createModelProfile } from '../modules/fold/runtime/model-profile.mjs';
import { createSession } from '../modules/fold/runtime/session.mjs';
import { openHistory } from '../modules/fold/runtime/history.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const frame = (content, finish_reason = null) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason }] }) + '\n\n';
const toolCall = (index, id, name, args) => ({
  index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});
const toolReply = (...tool_calls) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }] }) + '\n\n';
const ability = (id, action, ref, index = 0) => toolCall(index, id, 'vability', { action, ref });
const toolNames = req => req.body.tools.map(tool => tool.function.name).sort();

function replyStream(res, data) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(data + 'data: [DONE]\n\n');
}

async function loopback(t, reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, method: req.method, body: JSON.parse(body) });
    reply(res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const profile = createModelProfile({ baseUrl, modelId: 'fixture-chat', contextWindow: 4096, maxTokens: 64, temperature: 0 }, 'test-only');
  return { profile, requests };
}

import { createTopicModel } from '../modules/fold/model/topic-model.mjs';
import { lightMemo } from '../modules/fold/model/lightmemo.mjs';

for (const replay of [false, true]) test(`explicit grant: no diary replay (filtered Ink: ${replay})`, async t => {
  const search = id => toolReply(toolCall(0,id,'memory_search',{query:'mint'}));
  const steps = [toolReply(ability('a','load','lightmemo')), search('b'), search('c'), frame('ok','stop'), frame('clean','stop')];
  const {profile,requests} = await loopback(t,(res,n)=>replyStream(res,steps[n-1]));
  const model = createTopicModel(()=>{});
  model.activate(profile);
  const seen = [];
  const recall = async q => { seen.push(q); return q === 'mint' ? 'SYNTHETIC_SECRET' : ''; };
  recall.status = () => ({});
  model.setSource(model.identity,'memory',{allowSearch:true,recall});
  const root = await mkdtemp(join(tmpdir(),'memo-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const ink = { capacity: 8192, adjacentUser: true, mark_history: ({tool}) => tool === 'vability', resend: () => true };
  const binding = replay ? { bindRun: () => ({ ...model.bindRun(), ink }) } : model;
  const s = createSession(await openHistory(join(root,'topic')),undefined,binding);
  t.after(()=>s.close());
  for (const [revision,answer] of [[0,'ok'],[2,'clean']]) {
    await s.send({user:'go',requestId:randomUUID(),revision});
    await t.waitFor(()=>assert.equal(s.snapshot().live,null));
    assert.equal(s.snapshot().turns.at(-1).assistant,answer);
  }
  assert.deepEqual(toolNames(requests[0]),['vability']);
  assert.ok(toolNames(requests[1]).includes('memory_search'));
  assert.deepEqual(seen,['go','mint','go']);
  const receipt = n => requests[n].body.messages.at(-1);
  assert.equal(receipt(2).tool_call_id,'b');
  assert.match(receipt(2).content,/SYNTHETIC_SECRET/);
  assert.match(receipt(3).content,/budget exhausted/);
  assert.equal(requests[4].body.messages.some(m => m.name === 'threadfold_ink' && m.content.includes('vability')), replay);
  assert.doesNotMatch(JSON.stringify([requests[4].body,s.snapshot()]),/SYNTHETIC_SECRET/);
});

test('invalid scope and late results cannot pass',async()=>{
  const ctl = new AbortController(), row = {}, signal = new AbortController().signal;
  const {promise,resolve} = Promise.withResolvers();
  let count = 0;
  const [reader] = lightMemo({recall:()=>{count++;return promise;}},ctl.signal,()=>row).readers;
  assert.equal(await reader.read({query:'mint',diary:'other'},signal),'Invalid query');
  assert.equal(count,0);
  const pending = reader.read({query:'mint'},signal);
  ctl.abort(); resolve('late');
  await assert.rejects(pending,{name:'AbortError'});
  await assert.rejects(reader.read({query:'mint'},signal),{name:'AbortError'});
  assert.equal(count,1);
});
