import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { previewBridge } from '../runtime/preview-ipc.mjs';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(dialogImpl = async () => ({ canceled: true, filePaths: [] })) {
  const handlers = new Map();
  const ipc = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };
  const frame = { url: 'file:///main.html' };
  const wc = new EventEmitter();
  wc.mainFrame = frame;
  const win = { webContents: wc };
  const dialogCalls = [];
  const dialog = {
    showOpenDialog(targetWin, options) {
      dialogCalls.push({ targetWin, options });
      return dialogImpl(targetWin, options);
    },
  };
  const dispose = previewBridge(ipc, win, frame.url, dialog);
  const rawHandler = handlers.get('fold:preview');
  const invoke = (payload, event = { sender: wc, senderFrame: frame }) => rawHandler(event, payload);
  return { handlers, wc, frame, win, dialogCalls, dispose, rawHandler, invoke };
}

async function setupFixtures(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fold-prev-ipc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ws = join(dir, 'ws');
  const ws2 = join(dir, 'ws-2');
  const pic = join(dir, 'pic.png');
  await mkdir(ws);
  await mkdir(ws2);
  await writeFile(join(ws, 'note.txt'), 'hello ipc');
  await writeFile(pic, TINY_PNG);
  return { dir, ws, ws2, pic };
}

test('scope change clears previous grants and fences a pending native picker', async t => {
  const { ws, pic } = await setupFixtures(t);
  const pending = deferred();
  const h = createHarness((_, options) => options.properties.includes('openDirectory')
    ? { canceled: false, filePaths: [ws] } : pending.promise);
  t.after(h.dispose);
  const { handle } = await h.invoke({ v: 1, op: 'pickWorkspace' });
  assert.ok(handle);
  const late = h.invoke({ v: 1, op: 'pickImage' });
  assert.equal(await h.invoke({ v: 1, op: 'clear' }), true);
  pending.resolve({ canceled: false, filePaths: [pic] });
  assert.deepEqual(await late, { error: 'UNAVAILABLE' });
  assert.deepEqual(await h.invoke({ v: 1, op: 'list', handle }), { error: 'UNAVAILABLE' });
});

test('preview IPC enforces trusted sender and mainFrame origin', async () => {
  const h = createHarness();
  try {
    assert.equal((await h.invoke({ v: 1, op: 'pickWorkspace' }, { sender: {}, senderFrame: h.frame })).error, 'FORBIDDEN');
    assert.equal((await h.invoke({ v: 1, op: 'pickWorkspace' }, { sender: h.wc, senderFrame: null })).error, 'FORBIDDEN');
    assert.equal((await h.invoke({ v: 1, op: 'pickWorkspace' }, { sender: h.wc, senderFrame: { url: h.frame.url } })).error, 'FORBIDDEN');

    h.frame.url = 'https://evil.example/';
    assert.equal((await h.invoke({ v: 1, op: 'pickWorkspace' })).error, 'FORBIDDEN');

    h.frame.url = 'file:///main.html';
    assert.equal(await h.invoke({ v: 1, op: 'pickWorkspace' }), null);
  } finally {
    h.dispose();
  }
});

test('preview IPC rejects raw paths, invalid shapes, and extra fields', async t => {
  const { ws, pic } = await setupFixtures(t);
  const h = createHarness();
  try {
    for (const payload of [
      null,
      { v: 2, op: 'pickWorkspace' },
      { v: 1, op: 'pickWorkspace', path: ws },
      { v: 1, op: 'pickImage', path: pic },
      { v: 1, op: 'grantImage', handle: pic },
      { v: 1, op: 'read' },
      { v: 1, op: 'read', handle: 123 },
      { v: 1, op: 'read', handle: 'a'.repeat(81) },
      { v: 1, op: 'read', handle: 'note.txt', extra: true },
    ]) {
      assert.deepEqual(await h.invoke(payload), { error: 'INVALID' });
    }

    for (const op of ['list', 'read', 'revoke']) {
      assert.deepEqual(await h.invoke({ v: 1, op, handle: '/x/note.txt' }), { error: 'UNAVAILABLE' });
    }
    if (ws.length <= 80) {
      assert.deepEqual(await h.invoke({ v: 1, op: 'list', handle: ws }), { error: 'UNAVAILABLE' });
    } else {
      assert.deepEqual(await h.invoke({ v: 1, op: 'list', handle: ws }), { error: 'INVALID' });
    }
    assert.equal(h.dialogCalls.length, 0);
  } finally {
    h.dispose();
  }
});

test('preview IPC handles picker cancellation, selection, busy guard and dialog errors', async t => {
  const { ws, ws2, pic } = await setupFixtures(t);
  let nextDialog = async () => ({ canceled: true, filePaths: [ws] });
  const h = createHarness((win, opts) => nextDialog(win, opts));
  try {
    assert.equal(await h.invoke({ v: 1, op: 'pickWorkspace' }), null);
    assert.equal(h.dialogCalls[0].targetWin, h.win);
    assert.deepEqual(h.dialogCalls[0].options, { properties: ['openDirectory'] });

    nextDialog = async () => ({ canceled: false, filePaths: [ws, ws2] });
    assert.equal(await h.invoke({ v: 1, op: 'pickWorkspace' }), null);

    nextDialog = async () => ({ canceled: false, filePaths: [] });
    assert.equal(await h.invoke({ v: 1, op: 'pickImage' }), null);
    assert.deepEqual(h.dialogCalls[2].options, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'PNG / JPEG / WebP / GIF', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
    });

    nextDialog = async () => ({ canceled: false, filePaths: [pic, pic] });
    const multi = await h.invoke({ v: 1, op: 'pickImage' });
    assert.equal(Array.isArray(multi.items), true);
    assert.equal(multi.items.length, 2);

    const pending = deferred();
    nextDialog = () => pending.promise;
    const firstPick = h.invoke({ v: 1, op: 'pickWorkspace' });
    assert.deepEqual(await h.invoke({ v: 1, op: 'pickImage' }), { error: 'BUSY' });
    pending.resolve({ canceled: false, filePaths: [ws] });
    const root = await firstPick;
    assert.equal(root.name, basename(ws));
    assert.notEqual(root.handle, ws);

    const [entry] = await h.invoke({ v: 1, op: 'list', handle: root.handle });
    assert.equal(entry.name, 'note.txt');
    assert.deepEqual(await h.invoke({ v: 1, op: 'read', handle: entry.handle }), { text: 'hello ipc' });

    nextDialog = async () => { throw new Error(pic); };
    assert.deepEqual(await h.invoke({ v: 1, op: 'pickImage' }), { error: 'UNAVAILABLE' });

    nextDialog = async () => ({ canceled: false, filePaths: [pic] });
    const img = await h.invoke({ v: 1, op: 'pickImage' });
    assert.equal(img.name, 'pic.png');
    const imgData = await h.invoke({ v: 1, op: 'read', handle: img.handle });
    assert.ok(imgData.dataUrl.startsWith('data:image/png;base64,'));
    await h.invoke({ v: 1, op: 'revoke', handle: img.handle });
    assert.deepEqual(await h.invoke({ v: 1, op: 'read', handle: img.handle }), { error: 'UNAVAILABLE' });
  } finally {
    h.dispose();
  }
});

test('preview IPC drops late results and revokes handles after navigation or crash', async t => {
  const { ws, pic } = await setupFixtures(t);
  let nextDialog = async () => ({ canceled: false, filePaths: [ws] });
  const h = createHarness((win, opts) => nextDialog(win, opts));
  try {
    const root = await h.invoke({ v: 1, op: 'pickWorkspace' });
    const [entry] = await h.invoke({ v: 1, op: 'list', handle: root.handle });

    const lateRead = h.invoke({ v: 1, op: 'read', handle: entry.handle });
    h.wc.emit('did-start-loading');
    assert.deepEqual(await lateRead, { error: 'UNAVAILABLE' });
    assert.deepEqual(await h.invoke({ v: 1, op: 'list', handle: root.handle }), { error: 'UNAVAILABLE' });

    const lateWsPick = deferred();
    nextDialog = () => lateWsPick.promise;
    const wsPick = h.invoke({ v: 1, op: 'pickWorkspace' });
    h.wc.emit('did-start-loading');
    lateWsPick.resolve({ canceled: false, filePaths: [ws] });
    assert.deepEqual(await wsPick, { error: 'UNAVAILABLE' });

    const lateImgPick = deferred();
    nextDialog = () => lateImgPick.promise;
    const imgPick = h.invoke({ v: 1, op: 'pickImage' });
    h.wc.emit('render-process-gone');
    lateImgPick.resolve({ canceled: false, filePaths: [pic] });
    assert.deepEqual(await imgPick, { error: 'UNAVAILABLE' });

    nextDialog = async () => ({ canceled: false, filePaths: [pic] });
    const img = await h.invoke({ v: 1, op: 'pickImage' });
    assert.equal(img.name, 'pic.png');
    h.wc.emit('render-process-gone');
    assert.deepEqual(await h.invoke({ v: 1, op: 'read', handle: img.handle }), { error: 'UNAVAILABLE' });
  } finally {
    h.dispose();
  }
});

test('preview IPC dispose removes handlers, detaches listeners, and cancels in-flight picks', async t => {
  const { ws } = await setupFixtures(t);
  const pending = deferred();
  const h = createHarness(() => pending.promise);

  assert.equal(h.handlers.has('fold:preview'), true);
  assert.equal(h.wc.listenerCount('did-start-loading'), 1);
  assert.equal(h.wc.listenerCount('render-process-gone'), 1);

  const inFlight = h.invoke({ v: 1, op: 'pickWorkspace' });
  h.dispose();

  assert.equal(h.handlers.size, 0);
  assert.equal(h.wc.listenerCount('did-start-loading'), 0);
  assert.equal(h.wc.listenerCount('render-process-gone'), 0);

  pending.resolve({ canceled: false, filePaths: [ws] });
  assert.deepEqual(await inFlight, { error: 'UNAVAILABLE' });
  assert.deepEqual(await h.invoke({ v: 1, op: 'pickWorkspace' }), { error: 'FORBIDDEN' });
  assert.deepEqual(await h.invoke({ v: 1, op: 'read', handle: 'any' }), { error: 'FORBIDDEN' });
});
