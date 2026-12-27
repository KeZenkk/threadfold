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
const requests = [];
const first = Promise.withResolvers();
const frame = (content, finish_reason, usage) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { content }, finish_reason }], usage,
}) + '\n\n';
const server = createServer(async (req, res) => {
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) body += chunk;
  requests.push({ url: req.url, authorized: req.headers.authorization === 'Bearer demo-key', ...JSON.parse(body) });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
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
  const role = join(root, 'Agent', '示例.txt');
  await fs.mkdir(join(root, 'Agent'));
  await fs.writeFile(role, '角色甲 · {{Date}}');
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  let approved = false;
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [role] });
  dialog.showMessageBox = async (_, opts) => {
    assert(opts.message.includes(baseUrl) && opts.detail.includes('随想录'));
    return { response: Number(approved) };
  };
  const win = await openWindow(root);
  const run = source => js(win, source);
  const idle = () => wait(win, `document.querySelector('#status').dataset.phase === 'idle'`);
  async function open() {
    const ready = once(app, 'web-contents-created');
    await run('nextUiAccountSettingsBtn.click()');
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
  assert(await run(`modelPicker.matches(':popover-open') && onlineChoice.hidden && !preferences.open &&
    offlineChoice.ariaPressed === 'true' && !modelPicker.querySelector('input')`));
  await run('offlineChoice.click()');
  let child = await open();
  await run(`nightMode.value='dark'; nightMode.dispatchEvent(new Event('change'))`);
  await wait(child, `document.documentElement.style.colorScheme === 'dark'`);
  win.setContentSize(500, 560);
  await wait(win, `innerWidth <= 501 && modelPanel.getBoundingClientRect().bottom <= document.querySelector('.pref-body').getBoundingClientRect().top + 1`);
  await wait(child, `innerWidth < 500 && innerHeight < 360`);
  assert(await js(child, `document.documentElement.scrollWidth <= innerWidth && document.querySelector('#apply').getBoundingClientRect().bottom <= innerHeight`));
  win.setContentSize(1100, 760);
  await run(`nightMode.value='light'; nightMode.dispatchEvent(new Event('change'))`);
  await wait(child, `document.documentElement.style.colorScheme === 'light' && innerWidth > 500`);
  await js(child, `baseUrl.value='${baseUrl}'; modelId.value='local-fixture'; remember.checked=true; files.click()`);
  await wait(child, `document.querySelector('#system').value.includes('{{示例}}')`);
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
  assert(!saved.includes('demo-key') && !saved.includes('示例'));
  await wait(win, `!preferences.open && !preferences.getAnimations().length`);
  async function choose(button) {
    await run('runMode.click()');
    await wait(win, `modelPicker.matches(':popover-open') && !modelPicker.getAnimations().length`);
    assert(await run(`(() => {
      const menu = modelPicker.getBoundingClientRect(), anchor = runMode.getBoundingClientRect();
      return !onlineChoice.hidden && onlineChoice.textContent === 'local-fixture' &&
        ${button}.ariaPressed === 'false' && menu.bottom <= anchor.top && menu.left >= 0 &&
        Math.abs(menu.right - anchor.right) < 2 && !preferences.open;
    })()`), '轻选菜单未对齐模型按钮或候选不符');
    await run(`${button}.click()`);
    await wait(win, `!modelPicker.matches(':popover-open') && ${button}.ariaPressed === 'true'`);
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
  const history = await fs.readFile(join(root, `topic-${topic.agentId}-${topic.id}`, 'history.json'), 'utf8');
  assert(!/demo-key|角色甲|角色乙/.test(history));
  await run('toggleInspector.click()');
  await wait(win, `!vcpSidePane.hidden && !vcpSidePane.getAnimations().length`);
  assert(await run(`getComputedStyle(usageText).whiteSpace === 'pre-line'`));
  await run(`topicList.querySelectorAll('button')[1].click()`);
  await idle();
  assert(await run(`runMode.innerText === '离线回声' && usageRow.hidden && onlineChoice.hidden && !onlineChoice.textContent`));
  assert((await run(`foldModel.select(${JSON.stringify(topic.scope)}, 'local-fixture')`)).error);
  await run(`topicList.querySelector('button').click()`);
  await idle();
  child = await open();
  assert(await js(child, `!offline.hidden && modelId.value === 'local-fixture' && !system.value`));
  const revoked = once(child.webContents, 'destroyed');
  await js(child, 'offline.click()');
  await revoked;
  await wait(win, `runMode.innerText === '离线回声' && usageRow.hidden`);
  assert((await run(`foldModel.select(${JSON.stringify(topic.scope)}, true)`)).error);
  await send('本地');
  await idle();
  assert.equal(requests.length, 2);
  child = await open();
  await js(child, `modelId.value='second-model'`);
  const enabled = once(child.webContents, 'destroyed');
  await submit();
  await enabled;
  await wait(win, `runMode.innerText === 'second-model'`);
  child = await open();
  assert(await js(child, `!offline.hidden && modelId.value === 'second-model' && !key.value`));
  const cancelled = once(child.webContents, 'destroyed');
  await js(child, `document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}))`);
  await cancelled;
  assert(await run('!preferences.open'));
  assert(!win.contentView.children.includes(child));
  const loaded = once(win.webContents, 'did-finish-load');
  win.reload();
  await loaded;
  await idle();
  await send('重载');
  await idle();
  assert.equal(requests.length, 2);
  assert(await run(`chatMessages.textContent.includes('离线回声 · 重载')`));
  console.log('PASS H2: trusted setup / cancel / SSE / usage / scoped history / template refresh / revoke / reload');
}

app.whenReady().then(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await exercise(join(await fs.realpath(app.getPath('userData')), 'synthetic'));
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
