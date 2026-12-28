import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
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
  return { call, sender, session, link, scope, events, getHandler: () => handler };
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

async function loadPreload(invoke, rel = '../desktop/preload.cjs') {
  const window = {};
  const listeners = new Map();
  const ipcRenderer = {
    invoke,
    on(ch, fn) { listeners.set(ch, fn); },
    removeListener(ch, fn) { if (listeners.get(ch) === fn) listeners.delete(ch); },
  };
  const contextBridge = { exposeInMainWorld(key, api) { window[key] = api; } };
  const source = await readFile(new URL(rel, import.meta.url), 'utf8');
  runInNewContext(source, { require: () => ({ contextBridge, ipcRenderer }) });
  return { ...window, listeners };
}

test('steer round trip clones only the accepted flag or the session error', async t => {
  const { call, session, scope } = setup();
  const data = { runId: '01234567-89ab-cdef-0123-456789abcdef', inputId: '12345678-90ab-cdef-0123-456789abcdef', user: '补充' };
  const req = { v: 1, scope, op: 'steer', ...data };
  session.steer = t.mock.fn(() => ({ accepted: true, delivery: Promise.resolve({ delivered: true }) }));
  assert.deepEqual(await call(req, { senderFrame: null }), { error: 'FORBIDDEN' });
  assert.deepEqual(await call({ ...req, images: [] }), { error: 'INVALID' });
  assert.equal(session.steer.mock.callCount(), 0);
  const { fold } = await loadPreload(async (channel, input) => {
    assert.equal(channel, 'fold:command');
    assert.deepEqual(structuredClone(input), req);
    return structuredClone(await call(structuredClone(input)));
  });
  const steer = () => fold.steer(scope, data.runId, data.inputId, data.user);
  assert.deepEqual(await steer(), { accepted: true });
  assert.deepEqual(session.steer.mock.calls[0].arguments, [data]);
  session.steer = () => ({ error: 'STALE' });
  assert.deepEqual(await steer(), { error: 'STALE' });
});

test('web tools preload keeps secret setter out of chat and routes key writes through setup preload', async () => {
  const { foldWebTools, listeners } = await loadPreload((channel, req) => {
    assert.equal(channel, 'fold:web-tools');
    return structuredClone(req);
  });
  assert.equal('setBraveKey' in foldWebTools, false);
  assert.deepEqual(foldWebTools.status(), { op: 'status' });
  assert.deepEqual(foldWebTools.clearBraveKey(), { op: 'clearBraveKey' });
  let updated;
  const off = foldWebTools.onUpdated(state => { updated = state; });
  listeners.get('fold:web-tools-updated')?.(null, { braveConfigured: true });
  assert.deepEqual(updated, { braveConfigured: true });
  off();
  assert.equal(listeners.has('fold:web-tools-updated'), false);

  const { modelSetup } = await loadPreload((channel, req) => {
    assert.equal(channel, 'fold:setup');
    return structuredClone(req);
  }, '../desktop/model/preload.cjs');
  assert.deepEqual(await modelSetup.braveStatus(), { op: 'braveStatus' });
  assert.deepEqual(await modelSetup.setBraveKey('synthetic'), { op: 'setBraveKey', key: 'synthetic', persist: true });
  assert.deepEqual(await modelSetup.setBraveKey('synthetic', 0), { op: 'setBraveKey', key: 'synthetic', persist: false });
  assert.deepEqual(await modelSetup.clearBraveKey(), { op: 'clearBraveKey' });
});

test('preload remove forwards only scope, runId and revision through the registered main frame', async t => {
  const { call, session, scope } = setup();
  const runId = '01234567-89ab-cdef-0123-456789abcdef';
  const req = { v: 1, scope, op: 'remove', runId, revision: 4 };
  const result = { ok: true, revision: 5, user: '原文', images: [{ name: '图.png', mimeType: 'image/png', data: 'YWJj' }] };
  session.remove = t.mock.fn(async () => result);
  assert.deepEqual(await call(req, { senderFrame: null }), { error: 'FORBIDDEN' });
  for (const input of [{ ...req, scope: 'other' }, { ...req, images: [] }, { ...req, user: '改写' },
    { v: 1, scope, op: 'remove', runId }, { v: 1, scope, op: 'remove', revision: 4 }]) {
    assert.deepEqual(await call(input), { error: 'INVALID' });
  }
  assert.equal(session.remove.mock.callCount(), 0);
  const window = await loadPreload((channel, input) => {
    assert.equal(channel, 'fold:command');
    assert.deepEqual(structuredClone(input), req);
    return call(input);
  });
  assert.deepEqual(await window.fold.remove(scope, runId, 4), result);
  assert.deepEqual(session.remove.mock.calls.map(c => c.arguments), [[runId, 4]]);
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
