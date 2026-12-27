'use strict';
if (!process.versions.electron) return require('./run-smoke.cjs')(__filename);
const { app, dialog, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { join } = require('node:path');
const fs = require('node:fs/promises');
const { openWindow } = require('../desktop/main.cjs');
const js = (win, source) => win.webContents.executeJavaScript(source);
const wait = (win, condition) => js(win, `(async () => {
  const start = performance.now();
  while (!(${condition})) {
    if (performance.now() - start > 8000) throw new Error('Timeout: ' + ${JSON.stringify(condition)} + ' / ' + document.querySelector('#error, #status')?.textContent);
    await new Promise(resolve => setTimeout(resolve, 30));
  }
})()`);
const requests = [], queries = [];
const longQuestion = '长问'.repeat(6000), longReply = '长答'.repeat(7000);
const first = Promise.withResolvers();
const frame = (content, finish_reason, usage) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { content }, finish_reason }], usage,
}) + '\n\n';
const server = createServer(async (req, res) => {
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) body += chunk;
  if (req.url === '/v1/memory/search') {
    assert.equal(req.headers.authorization, 'Bearer fixture-read');
    queries.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ direct: [{ diary: 'synthetic', text: 'DIARY_PRIVATE' }] }));
  }
  if (req.url === '/v1/models') {
    assert.equal(req.method, 'GET');
    assert.equal(body, '');
    assert.equal(req.headers.host, `127.0.0.1:${server.address().port}`);
    if (req.headers.authorization === 'Bearer denied-key') return res.writeHead(401).end('PRIVATE_ERROR');
    assert.equal(req.headers.authorization, 'Bearer demo-key');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'local-fixture' }, { id: 'choice-b' }, { id: 'not-selected' }] }));
    return;
  }
  requests.push({ url: req.url, authorized: req.headers.authorization === 'Bearer demo-key', ...JSON.parse(body) });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (requests.at(-1).messages.at(-1).content === longQuestion) {
    res.write(frame(longReply.slice(0, 8000), null));
    return res.end(frame(longReply.slice(8000), 'stop') + 'data: [DONE]\n\n');
  }
  if (requests.at(-1).messages.at(-1).content === '截断检查') {
    return res.end(frame('部分回复', 'length') + 'data: [DONE]\n\n');
  }
  if (requests.length === 3) {
    const delta = { reasoning_content: 'PRIVATE_HOP', tool_calls: [{ index: 0, id: 'read_1', type: 'function',
      function: { name: 'read_note', arguments: '{}' } }] };
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 12, completion_tokens: 3, prompt_cache_hit_tokens: 4 } }) + '\n\ndata: [DONE]\n\n');
    return;
  }
  res.write(frame('第一段', null));
  if (requests.length === 1) await first.promise;
  res.end(frame('与终稿', 'stop', { prompt_tokens: 31, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 0 } }) + 'data: [DONE]\n\n');
});

async function exercise(root) {
  const { openRegistry } = await import('../runtime/registry.mjs');
  const registry = await openRegistry(root);
  const agent = await registry.createAgent('星野');
  const topic = await registry.createTopic(agent.id, '随想录');
  await registry.createTopic(agent.id, '另一个话题');
  const role = join(root, 'agents', agent.id, 'system.md');
  await fs.mkdir(join(root, 'agents', agent.id), { recursive: true });
  await fs.writeFile(role, '角色甲 · {{Date}}');
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  let approved = false;
  let targetTopic = '随想录';
  dialog.showMessageBox = async (_, opts) => {
    assert((opts.message + opts.detail).includes(baseUrl) && opts.detail.includes(targetTopic));
    return { response: Number(approved) };
  };
  const win = await openWindow(root);
  const run = source => js(win, source);
  const idle = () => wait(win, `document.querySelector('#status').dataset.phase === 'idle'`);
  async function open(viaPicker = false) {
    const ready = once(app, 'web-contents-created');
    await run(viaPicker ? 'manageModels.click()' : 'nextUiAccountSettingsBtn.click()');
    const [, contents] = await ready;
    await wait(win, `preferences.open && !preferences.getAnimations().length`);
    const child = win.contentView.children.find(v => v.webContents === contents);
    assert(child && child.webContents.session !== win.webContents.session);
    await wait(child, `document.querySelector('#apply')?.disabled === false && innerWidth > 0`);
    assert.equal(BrowserWindow.getAllWindows().length, 1);
    assert(await run(`preferences.matches(':modal') && !document.querySelector('input[type=password], #configureModel')`));
    assert(await js(child, `!window.fold && !window.foldModel && !key.value && !document.querySelector('dialog')`));
    const slot = await run('modelPanel.getBoundingClientRect().toJSON()');
    const bounds = child.getBounds();
    for (const k of ['x', 'y', 'width', 'height']) assert(Math.abs(slot[k] - bounds[k]) <= 1, JSON.stringify({slot, bounds}));
    return child;
  }
  async function send(text) {
    await run(`messageInput.value=${JSON.stringify(text)}; messageInput.dispatchEvent(new Event('input')); sendMessageBtn.click()`);
  }
  await idle();
  assert(await run(`!window.modelSetup && !window.require`));
  assert((await run(`foldModel.configure('other')`)).error);
  await send('LOCAL-ONLY');
  await wait(win, `chatMessages.textContent.includes('离线回声 · LOCAL-ONLY')`);
  await idle();
  await run('runMode.click()');
  await wait(win, `modelPicker.matches(':popover-open') && modelHint.textContent.includes('添加服务商')`);
  assert(await run(`!modelList.childElementCount && !preferences.open && document.activeElement === modelSearch &&
    offlineChoice.ariaPressed === 'true' && !modelPicker.querySelector('input:not([type=search])')`));
  let child = await open(true);
  await run(`nightMode.value='dark'; nightMode.dispatchEvent(new Event('change'))`);
  await wait(child, `document.documentElement.style.colorScheme === 'dark'`);
  win.setContentSize(500, 560);
  await wait(win, `innerWidth <= 501 && modelPanel.getBoundingClientRect().bottom <= document.querySelector('.pref-body').getBoundingClientRect().top + 1`);
  await wait(child, `innerWidth < 500 && innerHeight < 360`);
  assert(await js(child, `document.documentElement.scrollWidth <= innerWidth && document.querySelector('#apply').getBoundingClientRect().bottom <= innerHeight`));
  win.setContentSize(1100, 760);
  await run(`nightMode.value='light'; nightMode.dispatchEvent(new Event('change'))`);
  await wait(child, `document.documentElement.style.colorScheme === 'light' && innerWidth > 500`);
  assert(await js(child, `!advanced.open && !!document.querySelector('#folder')`));
  await js(child, `baseUrl.value='http://localhost/v1'; key.value='demo-key'; discover.click()`);
  await wait(child, `!setup.inert && document.querySelector('#error').textContent.includes('未发送请求')`);
  await js(child, `key.value='stale'; baseUrl.value='http://localhost:${server.address().port}/v1'; baseUrl.dispatchEvent(new Event('input'))`);
  assert(await js(child, `!key.value`));
  await js(child, `key.value='denied-key'; discover.click()`);
  await wait(child, `!setup.inert && document.querySelector('#error').textContent.includes('401')`);
  assert(await js(child, `!/PRIVATE_ERROR|denied-key/.test(document.body.textContent)`));
  await js(child, `key.value='demo-key'; remember.checked=true; discover.click()`);
  await wait(child, `!setup.inert && candidates.childElementCount === 3`);
  await js(child, `candidates.querySelector('button').click(); candidates.querySelectorAll('input')[1].click()`);
  assert(await js(child, `modelId.value === 'local-fixture' && !catalog.hidden`));
  assert(await js(child, `!document.querySelector('#system, #files, textarea') && !window.modelSetup.files`));
  const submit = () => js(child, `key.value='demo-key'; document.querySelector('#apply').click(); key.value === ''`);
  assert(await submit());
  await wait(child, `document.querySelector('#error').textContent.includes('取消')`);
  assert.equal(requests.length, 0);
  approved = true;
  const closed = once(child.webContents, 'destroyed');
  await submit();
  await closed;
  await wait(win, `runMode.innerText === 'local-fixture'`);
  const saved = await fs.readFile(join(root, 'profile.json'), 'utf8');
  assert(!saved.includes('demo-key') && !saved.includes('示例') && saved.includes('choice-b') && !saved.includes('not-selected'));
  await wait(win, `!preferences.open && !preferences.getAnimations().length`);
  async function menu() {
    await run('runMode.click()');
    await wait(win, `modelPicker.matches(':popover-open') && !modelPicker.getAnimations().length && modelList.childElementCount === 2`);
    assert(await run(`(() => {
      const menu = modelPicker.getBoundingClientRect(), anchor = runMode.getBoundingClientRect();
      return menu.bottom <= anchor.top && menu.left >= 0 && menu.top >= 0 &&
        Math.abs(menu.right - anchor.right) < 2 && !preferences.open && !modelList.textContent.includes('not-selected');
    })()`), '菜单未对齐或候选范围错误');
  }
  async function choose(button) {
    await menu();
    const local = button === 'offlineChoice';
    const target = local ? 'offlineChoice' : `modelList.querySelector('button')`;
    assert(await run(`modelList.querySelector('button').firstChild.data === 'local-fixture' && ${target}.ariaPressed === 'false'`));
    await run(`${target}.click()`);
    await wait(win, `!modelPicker.matches(':popover-open') && offlineChoice.ariaPressed === '${local}' && !modelList.childElementCount`);
  }
  await send('第一问');
  await wait(win, `chatMessages.textContent.includes('第一段') && document.querySelector('#status').dataset.phase === 'running'`);
  first.resolve();
  await idle();
  await wait(win, `usageText.textContent.includes('31') && usageText.textContent.includes('缓存读 0')`);
  assert(await run(`chatMessages.textContent.includes('第一段与终稿')`));
  await choose('offlineChoice');
  await send('LOCAL-ONLY-SECOND');
  await idle();
  assert.equal(requests.length, 1);
  assert(await run(`chatMessages.textContent.includes('离线回声 · LOCAL-ONLY-SECOND') && usageRow.hidden`));
  await choose('onlineChoice');
  await fs.writeFile(role, '角色乙');
  await send('第二问');
  await idle();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert(requests.every(r => r.authorized && r.model === 'local-fixture' && !JSON.stringify(r).includes('LOCAL-ONLY')));
  assert.match(requests[0].messages[0].content, /^角色甲 · (?!.*\{\{).+/);
  assert.equal(requests[1].messages[0].content, '角色乙');
  assert.deepEqual(requests[1].messages.map(m => m.role), ['system', 'user', 'assistant', 'user']);
  const historyPath = join(root, `topic-${topic.agentId}-${topic.id}`, 'history.json');
  const history = await fs.readFile(historyPath, 'utf8');
  assert(!/demo-key|角色甲|角色乙/.test(history));
  await run('toggleInspector.click()');
  await wait(win, `!vcpSidePane.hidden && !vcpSidePane.getAnimations().length`);
  assert(await run(`getComputedStyle(usageText).whiteSpace === 'pre-line'`));
  await run(`topicList.querySelectorAll('button')[1].click()`);
  await idle();
  assert(await run(`runMode.innerText === '离线回声' && usageRow.hidden && !modelList.childElementCount`));
  assert((await run(`foldModel.select(${JSON.stringify(topic.scope)}, 'local-fixture')`)).error);
  await run(`topicList.querySelector('button').click()`);
  await idle();
  child = await open();
  assert(await js(child, `!offline.hidden && modelId.value === 'local-fixture' && !document.querySelector('#system')`));
  const note = join(root, 'note.md');
  const memo = join(root, 'memo.txt');
  await fs.writeFile(note, 'NOTE_SNAPSHOT');
  await fs.writeFile(memo, 'exclude OMIT_THIS\nwhale RECALL_MATCH');
  dialog.showOpenDialog = async (_, options) => ({ canceled: false,
    filePaths: [options.title.includes('关键词') ? memo : note] });
  const change = async (id, label) => {
    await js(child, `document.getElementById('${id}').click()`);
    await wait(child, `!setup.inert && document.getElementById('${id}').textContent.includes('${label}')`);
  };
  const dismiss = async () => {
    const gone = once(child.webContents, 'destroyed');
    await js(child, `document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}))`);
    await gone;
    await wait(win, `!preferences.open && !preferences.getAnimations().length`);
  };
  assert(await run('!window.foldModel.note && !window.foldModel.recall'));
  await change('noteAccess', '撤销');
  await change('recallAccess', '撤销');
  await dismiss();
  await fs.writeFile(note, 'MODIFIED_NO_SEND');
  await send('whale');
  await idle();
  await wait(win, `usageText.textContent.includes('输入 43') && usageText.textContent.includes('缓存读 4') && usageText.textContent.includes('请求 2 · 读取 1')`);
  assert.equal(requests.length, 4);
  assert.equal(requests[2].tools[0].function.name, 'read_note');
  assert.match(requests[2].messages.at(-1).content, /RECALL_MATCH/);
  assert.equal(requests[3].messages.at(-2).reasoning_content, 'PRIVATE_HOP');
  assert.match(JSON.stringify(requests[3].messages.at(-1)), /NOTE_SNAPSHOT/);
  assert.doesNotMatch(JSON.stringify(requests), /OMIT_THIS|MODIFIED_NO_SEND|LOCAL-ONLY/);
  child = await open();
  assert(await js(child, `sourceInfo.textContent.includes('第 2 行')`));
  await change('noteAccess', '授权');
  await change('recallAccess', '授权');
  assert(await run('!window.foldModel.vcp && !window.foldModel.forget'));
  await js(child, "diarySettings.open=true; diaryPort.value='" + server.address().port +
    "'; diaryName.value='synthetic'; diaryToken.value='fixture-read'; diaryAccess.click()");
  await wait(child, "!setup.inert && recallAccess.textContent.includes('撤销 VCP') && !diaryToken.value");
  assert.equal(queries.length, 0);
  await dismiss();
  await send('whale again');
  await idle();
  assert.equal(requests.length, 5);
  assert.equal(requests[4].tools, undefined);
  assert.deepEqual(queries, [{ query: 'whale again', diaries: ['synthetic'], k: 3, associate: false }]);
  assert.match(requests[4].messages.at(-1).content, /DIARY_PRIVATE/);
  assert.doesNotMatch(JSON.stringify(requests), /fixture-read/);
  child = await open();
  assert(await js(child, "sourceInfo.textContent.includes('命中 1 条') && !diaryToken.value"));
  await js(child, "document.getElementById('forget').click()");
  await wait(child, "!setup.inert && !diarySettings.hidden && !sourceInfo.textContent");
  await dismiss();
  assert.doesNotMatch(await fs.readFile(historyPath, 'utf8'), /DIARY_PRIVATE|fixture-read/);
  console.log('PASS VCP one query, scoped authorization and isolation');
  const disk = await fs.readFile(historyPath, 'utf8');
  assert.doesNotMatch(JSON.stringify(requests[4]) + disk, /RECALL_MATCH|NOTE_SNAPSHOT|PRIVATE_HOP/);
  console.log('PASS scoped note + recall / two-hop usage / independent revoke / clean next turn');
  await menu();
  await run(`modelList.querySelectorAll('.model-star')[1].click()`);
  assert(await run(`modelList.querySelector('button').firstChild.data === 'choice-b'`));
  approved = false;
  await run(`modelSearch.value='CHOICE'; modelSearch.dispatchEvent(new Event('input'));
    modelSearch.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await wait(win, `!modelPicker.inert && modelHint.textContent.includes('已取消')`);
  assert(await run(`modelList.childElementCount === 1 && runMode.innerText === 'local-fixture'`));
  approved = true;
  await run(`modelList.querySelector('button').click()`);
  await wait(win, `runMode.innerText === 'choice-b' && !modelPicker.matches(':popover-open')`);
  await send('切换后');
  await idle();
  assert.equal(requests[5].model, 'choice-b');
  assert.deepEqual(requests[5].messages.map(m => m.content), ['角色乙', '切换后']);
  console.log('PASS model discovery / candidate isolation / favorites / filter / cancel / clean switch');
  targetTopic = '另一个话题';
  await run(`topicList.querySelectorAll('button')[1].click()`);
  await idle();
  assert(await run(`runMode.innerText === '离线回声'`));
  await menu();
  assert(await run(`modelList.querySelector('button').firstChild.data === 'choice-b'`));
  await run(`modelSearch.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}))`);
  assert(await run(`document.activeElement === modelList.querySelector('button')`));
  await run(`document.activeElement.click()`);
  await wait(win, `runMode.innerText === 'choice-b' && !preferences.open`);
  assert.equal(requests.length, 6);
  child = await open();
  const otherClosed = once(child.webContents, 'destroyed');
  await js(child, 'offline.click()');
  await otherClosed;
  await wait(win, `!preferences.open && runMode.innerText === '离线回声'`);
  targetTopic = '随想录';
  await run(`topicList.querySelector('button').click()`);
  await idle();
  assert(await run(`runMode.innerText === 'choice-b'`));
  console.log('PASS independent topic grant / arrows / no automatic chat / independent revocation');
  child = await open();
  const revoked = once(child.webContents, 'destroyed');
  await js(child, 'offline.click()');
  await revoked;
  await wait(win, `runMode.innerText === '离线回声' && usageRow.hidden`);
  assert((await run(`foldModel.select(${JSON.stringify(topic.scope)}, true)`)).error);
  await send('本地');
  await idle();
  assert.equal(requests.length, 6);
  child = await open();
  assert(await js(child, `document.querySelector('#saved').options.length === 3 && !key.value`));
  assert(await js(child, `!document.getElementById('maxTokens')`));
  await js(child, `modelId.value='second-model'; contextWindow.value='2097152'`);
  const enabled = once(child.webContents, 'destroyed');
  await submit();
  await enabled;
  await wait(win, `runMode.innerText === 'second-model'`);
  await send('截断检查');
  await wait(win, `chatMessages.querySelector('.message-item.user[data-state="failed"] .message-state')?.textContent.includes('服务端输出已达上限')`);
  await idle();
  assert.equal(requests.length, 7);
  assert(await run(`!chatMessages.textContent.includes('部分回复')`));
  console.log('PASS provider length → failed row hint without partial reply');
  assert(await run(`!messageInput.hasAttribute('maxlength')`));
  await send(longQuestion);
  await wait(win, `chatMessages.textContent.includes('长答'.repeat(7000))`);
  await idle();
  assert.equal(requests.length, 8);
  assert(!saved.includes('"maxTokens"'));
  for (const body of requests) {
    for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
      assert(!Object.hasOwn(body, field), `unexpected output cap: ${field}`);
    }
  }
  assert.deepEqual(requests[7].messages.map(m => m.content), ['角色乙', longQuestion]);
  assert.equal(await run(`Array.from(chatMessages.querySelectorAll('.assistant .md-content')).at(-1).textContent.trim()`), longReply);
  console.log('PASS no output cap in settings or 8 POSTs → question 12000 → reply 14000; no failed-turn replay');
  child = await open();
  assert(await js(child, `!offline.hidden && modelId.value === 'second-model' && !key.value`));
  await dismiss();
  assert(!win.contentView.children.includes(child));
  // Hold only this synthetic topic's first commit until main-frame navigation has revoked the model.
  const { syncBuiltinESMExports } = require('node:module');
  const { rename } = fs;
  const writing = Promise.withResolvers(), release = Promise.withResolvers();
  fs.rename = async (from, to) => {
    if (to === historyPath) {
      writing.resolve();
      await release.promise;
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await send('保存中刷新');
    await writing.promise;
    const loaded = once(win.webContents, 'did-finish-load');
    win.reload();
    await loaded;
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
    release.resolve();
  }
  await wait(win, `chatMessages.textContent.includes('保存中刷新')`);
  await idle();
  const refreshed = JSON.parse(await fs.readFile(historyPath, 'utf8')).turns.filter(t => t.user === '保存中刷新');
  assert.deepEqual(refreshed.map(t => t.status), ['cancelled']);
  assert(!Object.hasOwn(refreshed[0], 'assistant'));
  assert.equal(requests.length, 8);
  console.log('PASS reload during begin → cancelled once, no POST or offline reply');
  await send('重载');
  await idle();
  assert.equal(requests.length, 8);
  assert(await run(`chatMessages.textContent.includes('长答'.repeat(7000))`));
  assert(await run(`chatMessages.textContent.includes('离线回声 · 重载')`));
  console.log('PASS H2: trusted setup / cancel / SSE / usage / scoped history / role refresh / revoke / reload');
}

app.whenReady().then(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await exercise(join(await fs.realpath(app.getPath('userData')), 'synthetic'));
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
