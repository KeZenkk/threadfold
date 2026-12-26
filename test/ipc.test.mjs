import test from 'node:test';
import assert from 'node:assert/strict';
import { bridge } from '../runtime/ipc.cjs';

function setup() {
  const url = 'file:///index.html';
  const scope = 'local/one';
  const events = [];
  let handler;
  const ipc = { handle: (_, fn) => { handler = fn; }, removeHandler: () => { handler = null; } };
  const sender = { mainFrame: { url }, getURL: () => url, isDestroyed: () => false, send: (_, e) => events.push(e) };
  const event = { sender, senderFrame: sender.mainFrame };
  const session = { snapshot: revision => ({ revision }), send: () => assert.fail('unexpected send') };
  const link = bridge(ipc, sender, url, new Map([[scope, session]]));
  const call = (input, extra) => handler({ ...event, ...extra }, input);
  return { call, sender, link, scope, events, getHandler: () => handler };
}

test('only registered main frame, exact protocol and fixed scope can read or send', async () => {
  const { call, sender, scope } = setup();
  const req = { v: 1, scope, op: 'snapshot', revision: -1 };
  for (const extra of [{ senderFrame: null }, { senderFrame: { url: sender.mainFrame.url } }, { sender: {} }]) {
    assert.equal((await call(req, extra)).error, 'FORBIDDEN');
  }
  for (const input of [null, { ...req, op: 'write' }, { ...req, scope: '../one' }, { ...req, v: 2 },
    { ...req, op: 'send', requestId: 'test', user: 'text', messages: [] }, { ...req, revision: NaN }]) {
    assert.equal((await call(input)).error, 'INVALID');
  }
  sender.mainFrame.url = 'https://example.invalid/';
  assert.equal((await call(req)).error, 'FORBIDDEN');
});

test('one dirty notice until snapshot; disposable handler', async () => {
  const { call, scope, link, events, getHandler } = setup();
  for (let seq = 1; seq <= 1000; seq++) link.notify(scope, { seq });
  assert.equal(events.length, 1);
  assert.deepEqual(await call({ v: 1, scope, op: 'snapshot', revision: 3 }), { revision: 3 });
  link.notify(scope, { seq: 1001 });
  assert.deepEqual(events[1], { scope, seq: 1001 });
  link.dispose();
  assert.equal(getHandler(), null);
});
