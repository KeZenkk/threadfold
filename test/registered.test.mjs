import test from 'node:test';
import assert from 'node:assert/strict';
import { registeredFold } from '../desktop/vchat/registered.mjs';
import { createSend } from '../desktop/vchat/composer/send.mjs';
const topics = ['a','b'].map(id => ({id, agentId:'owner', scope:id}));

test('late registry open cannot republish the previous page', async () => {
  const gate = Promise.withResolvers();
  const registry = { select: (_, id) => id === 'a' ? gate.promise : {scope:id} };
  const fold = registeredFold({subscribe: () => () => {}, snapshot: scope => ({scope, revision:1, live:null, turns:[{runId:scope, user:scope, status:'completed', assistant:scope}]})}, registry, topics);
  let rows;
  const sender = createSend(fold, () => {}, value => { rows = value; });
  const first = sender.select('a');
  await sender.select('b');
  assert.equal(rows.at(-1).text, 'b');
  gate.resolve({scope:'a'});
  await first;
  assert.equal(rows.at(-1).text, 'b');
  sender.dispose();
});

test('wrong scope never reads a snapshot and is retryable', async () => {
  let calls = 0;
  const fold = registeredFold({snapshot: () => ++calls}, {select: () => ({scope:topics[0].scope})}, topics);
  await assert.rejects(fold.snapshot('b'));
  assert.equal(calls, 0);
  assert.equal(await fold.snapshot('a'), 1);
});
