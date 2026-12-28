import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createSend } from '../desktop/vchat/composer/send.mjs';
import { project } from '../runtime/context.mjs';
import { openHistory } from '../runtime/history.mjs';
import { bridge } from '../runtime/ipc.cjs';
import { previewBridge } from '../runtime/preview-ipc.mjs';
import { createSession } from '../runtime/session.mjs';

const scope = 'contract/topic';
const preload = await readFile(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');

// 只替换 Electron 传输和文件选择器，不在夹具里重写 window.fold 或投影消息行。
async function openChat(t, execute) {
  const root = await mkdtemp(join(tmpdir(), 'fold-contract-'));
  const history = await openHistory(join(root, 'topic'));
  const handlers = new Map();
  const ipc = {
    handle: (channel, fn) => handlers.set(channel, fn),
    removeHandler: channel => handlers.delete(channel),
  };
  const url = 'file:///main.html';
  const ipcRenderer = new EventEmitter();
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: { url }, getURL: () => url, isDestroyed: () => false,
    send: (channel, data) => ipcRenderer.emit(channel, {}, structuredClone(data)),
  });
  const commands = [];
  ipcRenderer.invoke = async (channel, data) => {
    const input = structuredClone(data);
    if (channel === 'fold:command') commands.push(input);
    return handlers.get(channel)({ sender, senderFrame: sender.mainFrame }, input);
  };
  const window = {};
  const contextBridge = { exposeInMainWorld: (key, value) => { window[key] = value; } };
  runInNewContext(preload, {
    process: { argv: [] },
    require(name) {
      assert.equal(name, 'electron');
      return { contextBridge, ipcRenderer };
    },
  });
  const topics = new Map();
  const link = bridge(ipc, sender, url, topics);
  const session = createSession(history, event => link.notify(scope, event), execute);
  topics.set(scope, session);
  const disposePreview = previewBridge(ipc, { webContents: sender }, url, {
    showOpenDialog: (_, options) => ({ filePaths: [options.filters ? join(root, 'private.png') : root] }),
  });
  const view = {};
  const send = createSend(window.fold, state => { view.state = state; }, rows => { view.rows = rows; });
  t.after(async () => {
    send.dispose();
    disposePreview();
    link.dispose();
    await session.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await send.select(scope);
  const phase = expected => t.waitFor(() => assert.equal(view.state.phase, expected), { timeout: 5000 });
  return { send, view, phase, commands, history, root, preview: window.foldPreview };
}

// 让测试控制分片和结算；断言放在 execute 外，避免被 Session 转成 failed。
function synthetic() {
  const calls = [];
  function execute(input) {
    const reply = Promise.withResolvers();
    calls.push({ input, request: project(input.history, input.runId), reply });
    return reply.promise;
  }
  return { execute, calls };
}

test('已打开图片和工作区时只发送原文；增量替换为唯一终稿', async t => {
  const { execute, calls } = synthetic();
  const { send, view, phase, commands, history, root, preview } = await openChat(t, execute);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await writeFile(join(root, 'private.png'), Buffer.from(png, 'base64'));
  await writeFile(join(root, 'private.md'), '仅限预览');
  const image = await preview.pickImage();
  const dir = await preview.pickWorkspace();
  const [note] = await preview.list(dir.handle);
  assert.equal((await preview.read(image.handle)).dataUrl, `data:image/png;base64,${png}`);
  assert.equal((await preview.read(note.handle)).text, '仅限预览');

  const user = '  **只发这行**\n🙂 ';
  send.edit(user);
  await send.send();
  assert.equal(calls.length, 1);
  const [{ input, request, reply }] = calls;
  const { runId, delta } = input;
  const { requestId } = input.history.turns[0];
  assert.deepEqual(commands.filter(c => c.op === 'send'), [{ v: 1, scope, op: 'send', requestId, revision: 0, user }]);
  assert.deepEqual(Object.keys(input).sort(), ['activity', 'delta', 'history', 'meterScope', 'reasoning', 'runId', 'signal']);
  assert.equal(typeof input.activity, 'function');
  assert(!Object.hasOwn(request, 'activity'));
  // H2 meters are keyed by identity, never by a topic ID, path or message.
  assert.deepEqual(input.meterScope, {});
  assert(Object.isFrozen(input.meterScope));
  assert.deepEqual(Reflect.ownKeys(input.meterScope), []);
  assert(!Object.hasOwn(request, 'meterScope'));
  assert.deepEqual(input.history, { version: 1, revision: 1, turns: [{ requestId, runId, user, status: 'pending' }] });
  assert.deepEqual(request.messages.map(m => m.role), ['system']);
  assert.equal(request.prompt.content, user);
  for (const token of [root, 'fold-contract-', 'private.', '仅限预览', png, image.handle, dir.handle, note.handle]) {
    assert.ok(!JSON.stringify(request).includes(token), '预览不得进入模型请求');
  }
  assert.equal(view.state.text, '');
  assert(!Object.hasOwn(request, 'reasoning'));
  input.reasoning('片段一', true);
  await t.waitFor(() => assert.equal(view.rows.at(-1).reasoning, '片段一'));
  input.reasoning('片段二');
  await t.waitFor(() => assert.equal(view.rows.at(-1).reasoning, '片段一片段二'));
  assert.equal(view.rows.at(-1).text, '');
  delta('临');
  delta('时');
  await t.waitFor(() => assert.equal(view.rows.at(-1).text, '临时'));
  assert.equal(view.state.phase, 'running');
  send.edit('下一稿');
  reply.resolve('校正后的终稿');
  await phase('idle');
  assert.deepEqual(view.rows, [
    { scope, runId, role: 'user', text: user, state: 'completed' },
    { scope, runId, role: 'assistant', text: '校正后的终稿', state: 'completed', reasoning: '片段一片段二' },
  ]);
  assert.equal(history.read().turns[0].assistant, '校正后的终稿');
  assert.doesNotMatch(JSON.stringify(history.read()), /片段一|reasoning/);
  assert.equal(view.state.text, '下一稿');
  assert.equal(view.state.canSend, true);
});

for (const status of ['failed', 'cancelled']) {
  test(`${status}：断流保留片段，主动停止撤稿；不投影未完成轮、不自动重发`, async t => {
    const { execute, calls } = synthetic();
    const { send, view, phase, history, root } = await openChat(t, execute);
    send.edit('未完成的问题');
    await send.send();
    const [{ input, reply }] = calls;
    input.delta('半截');
    await t.waitFor(() => assert.equal(view.rows.at(-1).text, '半截'));
    send.edit('继续');
    if (status === 'cancelled') {
      await send.stop();
      assert.equal(input.signal.aborted, true);
      assert.equal(input.signal.reason, 'stop');
      input.delta('迟到');
      reply.resolve('迟到的结果');
    } else {
      reply.reject(new Error('模拟断流'));
    }
    await phase('idle');
    const expected = [{ scope, runId: input.runId, role: 'user', text: '未完成的问题', state: status }];
    if (status === 'failed') expected.push({ scope, runId: input.runId, role: 'assistant', text: '半截', state: status });
    assert.deepEqual(view.rows, expected);
    const [disk] = (await openHistory(join(root, 'topic'))).read().turns;
    assert.equal(disk.partial, status === 'failed' ? '半截' : undefined);
    assert.equal(Object.hasOwn(history.read().turns[0], 'assistant'), false);
    assert.equal(calls.length, 1);
    await send.send();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].request.messages.map(m => m.role), ['system']);
    assert.equal(calls[1].request.prompt.content, '继续');
    calls[1].reply.resolve('已恢复');
    await phase('idle');
    assert.equal(view.rows.at(-1).text, '已恢复');
  });
}

test('终稿未保存：SEND 的 retry 只补交同一 run，不再调用模型', async t => {
  const { execute, calls } = synthetic();
  const { send, view, phase, history, commands } = await openChat(t, execute);
  t.mock.method(history, 'finish', async () => { throw new Error('模拟保存失败'); }, { times: 1 });
  send.edit('保存测试');
  await send.send();
  const [{ input, reply }] = calls;
  input.delta('草稿');
  reply.resolve('待保存的终稿');
  await phase('unsaved');
  assert.equal(view.rows.at(-1).text, '待保存的终稿');
  await send.retry();
  await phase('idle');
  assert.deepEqual(commands.filter(c => c.op === 'retry'), [{ v: 1, scope, op: 'retry', runId: input.runId }]);
  assert.equal(calls.length, 1);
  assert.equal(view.rows.length, 2);
  assert.equal(view.rows[1].state, 'completed');
  assert.equal(history.read().turns[0].assistant, '待保存的终稿');
});
