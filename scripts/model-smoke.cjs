'use strict';
const runSmoke = require('./run-smoke.cjs');
if (!process.versions.electron) return runSmoke(__filename);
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
const requests = [], referenceTurns = [], nativeTurns = [], queries = [];
const longQuestion = '长问'.repeat(6000), longReply = '长答'.repeat(7000);
const defaultRole = name => `你是${name}。用用户使用的语言回答，明确区分事实和推测。\n`;
const releaseThinking = Promise.withResolvers();
const releaseFirstText = Promise.withResolvers();
const first = Promise.withResolvers();
const frame = (content, finish_reason, usage) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { content }, finish_reason }], usage,
}) + '\n\n';
const listings = [];
const emptyProbes = [];
const breakStream = Promise.withResolvers();
const burst = Array.from({ length: 480 }, (_, i) => `第${i}片潮汐观测记录${i % 8 === 7 ? '\n\n' : '，'}`);
const stalled = Promise.withResolvers();
const lookupClosed = Promise.withResolvers();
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
    listings.push([req.method, req.headers.authorization, body]);
    if (req.headers.authorization === 'Bearer slow') {
      res.once('close', lookupClosed.resolve);
      stalled.resolve();
      return;
    }
    if (req.headers.authorization !== 'Bearer demo-key') {
      res.writeHead(401).end('sensitive body');
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: ['local-fixture', 'local-fast', 'local-fast', 'vendor/chat', '<bad>', 'demo-key'].map(id => ({ id })) }));
    return;
  }
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer demo-key');
  const payload = JSON.parse(body);
  for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    assert(!Object.hasOwn(payload, field), `unexpected output cap: ${field}`);
  }
  const probe = payload.messages.at(-1).content;
  if (['只有推理', '不可见字符', '拒绝参数', '服务不可用'].includes(probe)) {
    emptyProbes.push(payload);
    if (probe === '拒绝参数' || probe === '服务不可用') {
      return res.writeHead(probe === '拒绝参数' ? 400 : 503).end('PRIVATE_BODY');
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = { reasoning_content: 'PRIVATE_THINKING' };
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
    return res.end(frame(probe === '只有推理' ? '' : '\n\u200b\u2060', 'stop') + 'data: [DONE]\n\n');
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (payload.model === 'local-references') {
    referenceTurns.push(payload);
    const call = { index: 0, id: 'call_moon', type: 'function', function: {
      name: 'search_local_references', arguments: JSON.stringify({ query: '灯塔' }),
    } };
    const event = { choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] };
    res.end((referenceTurns.length === 1 ? `data: ${JSON.stringify(event)}\n\n` : frame('检索完成', 'stop')) + 'data: [DONE]\n\n');
    return;
  }
  const last = payload.messages.at(-1);
  if (payload.model === 'second-model') {
    nativeTurns.push(payload);
    if (last.content === longQuestion) {
      res.write(frame(longReply.slice(0, 8000), null));
      return res.end(frame(longReply.slice(8000), 'stop') + 'data: [DONE]\n\n');
    }
    if (last.content === '截断检查') {
      return res.end(frame('部分回复', 'length') + 'data: [DONE]\n\n');
    }
    if (last.role === 'user' && last.content.startsWith('whale\n')) {
      const delta = { reasoning_content: 'PRIVATE_HOP', tool_calls: [{ index: 0, id: 'read_1', type: 'function',
        function: { name: 'read_note', arguments: '{}' } }] };
      return res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 12, completion_tokens: 3, prompt_cache_hit_tokens: 4 } }) + '\n\ndata: [DONE]\n\n');
    }
  } else requests.push({ url: req.url, authorized: req.headers.authorization === 'Bearer demo-key', ...payload });
  if (last.content === '高频流') {
    // Windows 计时器可能按系统时钟粒度唤醒。每轮跨多个 I/O 周期回放一组分片。
    for (let i = 0; i < burst.length && !res.destroyed; i++) {
      if (!(i % 8)) await new Promise(resolve => setTimeout(resolve, 16));
      res.write(frame(burst[i], null));
      await new Promise(resolve => setImmediate(resolve));
    }
    res.end(frame('完毕', 'stop') + 'data: [DONE]\n\n');
    return;
  }
  if (last.content === '模拟断流') {
    res.write(frame('**保留片段**\n\n' + '海'.repeat(9000) + '尾部', null));
    await breakStream.promise;
    res.end();
    return;
  }
  if (requests.length === 1) {
    await releaseThinking.promise;
    const delta = { reasoning_content: 'PRIVATE_REASON' };
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
    await releaseFirstText.promise;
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
  const systemFile = join(root, 'agents', agent.id, 'system.md');
  const historyFile = join(root, `topic-${topic.agentId}-${topic.id}`, 'history.json');
  const role = join(root, 'Agent', '示例.txt');
  await fs.mkdir(join(root, 'Agent'));
  await fs.writeFile(role, '角色甲 · {{Date}}');
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [role] });
  dialog.showMessageBox = async () => assert.fail('设置操作不应再次确认');
  const win = await openWindow(root, undefined, root, runSmoke.testDisplay());
  const run = source => js(win, source);
  const idle = () => wait(win, `document.querySelector('#status').dataset.phase === 'idle'`);
  async function emulateFocus(wc) {
    wc.debugger.attach();
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  }
  await emulateFocus(win.webContents);
  async function checkPanel(view, visible) {
    for (let i = 0; i < 100 && view.getVisible() !== visible; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert(win.contentView.children.includes(view) && !view.webContents.isDestroyed(), '切页不应拆除配置视图');
    assert.equal(view.getVisible(), visible);
    assert(await run(`modelPanel.hidden === ${!visible} && (modelTab.ariaCurrent === 'page') === ${visible} &&
      [...document.querySelectorAll('.pref-body')].filter(p => p.getClientRects().length).length === ${visible ? 0 : 1}`));
    const slot = await run('modelPanel.getBoundingClientRect().toJSON()');
    if (!visible) return assert.equal(slot.width, 0);
    assert(slot.width > 0 && slot.height > 0);
    const bounds = view.getBounds();
    const zoom = win.webContents.getZoomFactor();
    for (const k of ['x', 'y', 'width', 'height']) assert(Math.abs(slot[k] * zoom - bounds[k]) <= 1, JSON.stringify({slot, bounds, zoom}));
  }
  const initialViews = win.contentView.children.length;
  async function open(action) {
    if (!action) {
      await run('nextUiAccountSettingsBtn.click()');
      await wait(win, `preferences.open && !preferences.getAnimations().length`);
      assert(await run(`!prefGeneral.hidden && sendKey.getClientRects().length && modelPanel.hidden && !modelTab.disabled`));
      assert.equal(win.contentView.children.length, initialViews, '通用页不应创建模型视图');
    }
    const ready = once(app, 'web-contents-created');
    await run(action ?? 'modelTab.click()');
    assert(await run(`preferences.open && !modelPanel.hidden && modelTab.ariaCurrent === 'page'`), '未进入模型服务页');
    const [, contents] = await ready;
    await wait(win, `preferences.open && !preferences.getAnimations().length`);
    const child = win.contentView.children.find(v => v.webContents === contents);
    assert(child && child.webContents.session !== win.webContents.session);
    await wait(child, `document.querySelector('#apply')?.disabled === false && innerWidth > 0`).catch(async error => {
      console.error('Model panel', { width: child.getBounds().width, visible: child.getVisible(),
        form: await js(child, `[document.readyState, innerWidth, document.getElementById('apply')?.disabled, document.getElementById('state')?.textContent]`) });
      throw error;
    });
    assert.equal(BrowserWindow.getAllWindows().length, 1);
    assert(await run(`preferences.matches(':modal') && !document.querySelector('input[type=password], #configureModel')`));
    assert(await js(child, `!window.fold && !window.foldModel && !key.value && !document.querySelector('dialog')`));
    assert.equal(win.webContents.getZoomFactor(), 1);
    await checkPanel(child, true);
    return child;
  }
  async function send(text) {
    await run(`messageInput.value=${JSON.stringify(text)}; messageInput.dispatchEvent(new Event('input')); sendMessageBtn.click()`);
  }
  async function dismiss() {
    const gone = once(child.webContents, 'destroyed');
    await js(child, `document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}))`);
    await gone;
    await wait(win, `!preferences.open && !preferences.getAnimations().length`);
    assert(!win.contentView.children.includes(child));
  }
  await idle();
  assert(await run(`!window.modelSetup && !window.require`));
  assert((await run(`foldModel.configure('other')`)).error);
  await send('LOCAL-ONLY');
  await wait(win, `chatMessages.textContent.includes('离线回声 · LOCAL-ONLY')`);
  await idle();
  await run('runMode.click()');
  assert(await run(`modelPicker.matches(':popover-open') && onlineChoice.hidden && !preferences.open &&
    offlineChoice.ariaPressed === 'true' && !modelPicker.querySelector('input') && !modelPicker.querySelector('.model-option:not([hidden])') &&
    !modelHint.hidden && modelHint.textContent.includes('所有助手通用') && manageModels.getClientRects().length`));
  await run('offlineChoice.click()');
  let child = await open('runMode.click(); manageModels.click()');
  assert(await run(`!modelPicker.matches(':popover-open')`));
  await emulateFocus(child.webContents);
  for (const keyCode of ['=', '0']) {
    for (const type of ['keyDown', 'keyUp']) child.webContents.sendInputEvent({ type, keyCode, modifiers: ['control'] });
    const expected = keyCode === '=' ? Math.sqrt(1.2) : 1;
    for (let i = 0; i < 100 && Math.abs(child.webContents.getZoomFactor() - expected) > 0.001; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const zoom = win.webContents.getZoomFactor();
    assert(Math.abs(zoom - expected) < 0.001, `主窗缩放 ${zoom} / ${expected}`);
    assert.equal(child.webContents.getZoomFactor(), zoom);
    await checkPanel(child, true);
  }
  console.log('PASS Ctrl zoom / reset / native model panel alignment');
  async function pickMenu(view, id, key) {
    const wc = view.webContents;
    assert(await js(view, `[...document.querySelectorAll('select')].every(s => getComputedStyle(s).appearance === 'base-select')`));
    await wc.executeJavaScript(`${id}.focus(); ${id}.showPicker()`, true);
    await wait(view, `${id}.matches(':open') && ${id}.querySelector('option:checked').getBoundingClientRect().height > 0`);
    await js(view, `Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {}))).then(() => true)`);
    assert(await js(view, `matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)').matches ===
      (getComputedStyle(${id}, '::picker(select)').transitionDuration === '0s')`));
    for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: key });
    if (key !== 'Escape') {
      for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Enter' });
    }
    await wait(view, `!${id}.matches(':open')`);
    assert(await run('preferences.open'));
  }
  const appearance = `document.querySelector('.pref-nav [aria-controls="prefAppearance"]').click()`;
  await js(child, `modelId.value='draft-only'`);
  await run(appearance);
  await checkPanel(child, false);
  await pickMenu(win, 'agentScene', 'Escape');
  await run(`nightMode.value='dark'; nightMode.dispatchEvent(new Event('change'))`);
  async function narrow(height) {
    win.setContentSize(500, height);
    await wait(win, 'innerWidth < 550 && innerHeight < 600');
    const width = await run('innerWidth');
    if (width > 501) win.setContentSize(500 - (width - 500), height);
  }
  await narrow(560);
  await wait(win, `innerWidth <= 501 && !prefAppearance.hidden`);
  await run('modelTab.click()');
  await checkPanel(child, true);
  await wait(child, `document.documentElement.style.colorScheme === 'dark' && innerWidth < 500`);
  assert(await js(child, `modelId.value === 'draft-only'`), '切回模型页丢失草稿');
  assert(await run(`(() => {
    const nav = document.querySelector('.pref-nav').getBoundingClientRect();
    const panel = modelPanel.getBoundingClientRect();
    const tab = modelTab.getBoundingClientRect();
    return !modelPanel.textContent && Math.abs(nav.bottom - panel.top) <= 1 &&
      Math.abs(nav.left - panel.left) <= 1 && Math.abs(nav.right - panel.right) <= 1 &&
      Math.abs(panel.bottom - preferences.getBoundingClientRect().bottom) <= 1 &&
      document.elementFromPoint(tab.x + tab.width / 2, tab.y + tab.height / 2) === modelTab;
  })()`), '窄窗模型页未独占横向菜单下方或入口不可点击');
  await narrow(480);
  await wait(child, `innerWidth < 500 && innerHeight < 360`);
  await checkPanel(child, true);
  assert(await js(child, `(() => {
    const apply = document.querySelector('#apply');
    const r = apply.getBoundingClientRect();
    return document.documentElement.scrollWidth <= innerWidth && r.bottom <= innerHeight && !apply.disabled &&
      document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === apply;
  })()`));
  await js(child, `parameters.querySelector('summary').click()`);
  await pickMenu(child, 'reasoningEffort', 'Down');
  assert.equal(await js(child, `reasoningEffort.value`), 'low');
  await js(child, `reasoningEffort.value=''; parameters.open=false`);
  console.log('PASS glass menus / Esc / ArrowDown / Enter / narrow model view');
  win.setContentSize(1100, 760);
  await run(appearance);
  await checkPanel(child, false);
  await run(`nightMode.value='light'; nightMode.dispatchEvent(new Event('change')); modelTab.click()`);
  await wait(child, `document.documentElement.style.colorScheme === 'light' && innerWidth > 500`);
  await checkPanel(child, true);
  assert(await js(child, `modelId.value === 'draft-only'`));
  assert.equal(listings.length, 0);
  await js(child, `baseUrl.value='http://localhost/v1'; key.value='demo-key'; discover.click()`);
  await wait(child, `!document.getElementById('apply').disabled && document.getElementById('error').textContent.includes('未发送请求')`);
  await js(child, `key.value='stale'; baseUrl.value='http://localhost:${server.address().port}/v1'; baseUrl.dispatchEvent(new Event('input'))`);
  assert(await js(child, `!key.value && key.required`));
  await js(child, `key.value='denied-key'; discover.click()`);
  await wait(child, `!document.getElementById('apply').disabled && document.getElementById('error').textContent.includes('401')`);
  assert(await js(child, `catalog.hidden && !/sensitive body|denied-key/.test(document.body.textContent)`));
  await js(child, `baseUrl.value='${baseUrl}'; modelId.value='local-fixture'; addModel.click(); key.value='slow'; discover.click()`);
  await stalled.promise;
  await js(child, `key.value=''; key.dispatchEvent(new Event('input')); discover.click()`);
  await lookupClosed.promise;
  await wait(child, `!document.getElementById('apply').disabled && document.getElementById('error').textContent.includes('密钥') &&
    document.getElementById('error').textContent.includes('未发送请求')`);
  assert.deepEqual(listings, [['GET','Bearer denied-key',''], ['GET','Bearer slow','']]);
  assert(await js(child, `catalog.hidden && !document.body.textContent.includes('sensitive body') && modelId.value==='local-fixture'`));
  await js(child, `key.value='demo-key'; discover.click()`);
  await wait(child, `!catalog.hidden && candidates.childElementCount===3`);
  assert.deepEqual(listings, [['GET','Bearer denied-key',''], ['GET','Bearer slow',''], ['GET','Bearer demo-key','']]);
  assert(await js(child, `candidates.querySelector('input').disabled && adopt.disabled && !setup.inert && document.documentElement.scrollWidth <= innerWidth`));
  assert(await run(`!window.modelSetup && !document.body.textContent.includes('local-fast') && offlineChoice.ariaPressed==='true'`));
  await js(child, `modelFilter.value='FAST'; modelFilter.dispatchEvent(new Event('input')); candidates.querySelector('input[value="local-fast"]').click()`);
  assert(await js(child, `candidates.querySelectorAll('label:not([hidden])').length===1 && !adopt.disabled`));
  assert(await js(child, `document.getElementById('apply').disabled`));
  await js(child, `adopt.click()`);
  assert(await js(child, `catalog.hidden && modelRows.childElementCount===2 && modelId.value==='local-fixture' && modelRows.querySelector('input[type=radio]').checked && modelRows.querySelectorAll('.model-id')[1].value==='local-fast'`));
  assert.equal(requests.length, 0);
  console.log('PASS explicit model discovery / abort / no anonymous request / dedupe / filter / draft only');
  assert(await js(child, `!document.getElementById('maxTokens') && !!document.querySelector('#folder') && titleOption.hidden && document.getElementById('agent').textContent==='星野' &&
    document.getElementById('topic').textContent==='随想录' && document.querySelector('#apply').type==='button'`));
  await js(child, `key.value='demo-key'; key.focus()`);
  for (const type of ['keyDown','char','keyUp']) child.webContents.sendInputEvent({type,keyCode:'Enter'});
  assert(await js(child, `key.value==='demo-key' && !setup.inert && baseUrl.value==='${baseUrl}'`));
  assert(await run('preferences.open && offlineChoice.ariaPressed === "true"'));
  const encrypted = await js(child, 'modelSetup.init().then(data => data.canSaveKey)');
  assert(await js(child, `!document.querySelector('#rememberKey,#remember') && contextWindow.value === '1000000' &&
    !parameters.open && !materials.open && !manage.open && modelId.getClientRects().length > 0`));
  await js(child, 'materials.open=true; files.click()');
  await wait(child, `document.querySelector('#system').value.includes('{{示例}}')`);
  const submit = () => js(child, `key.value='demo-key'; document.querySelector('#apply').click(); key.value === ''`);
  assert(await js(child, `aliases.textContent.includes('示例')`));
  assert.equal(requests.length, 0);
  const closed = once(child.webContents, 'destroyed');
  assert(await submit());
  await closed;
  await wait(win, `runMode.innerText === 'local-fixture'`);
  const saved = await fs.readFile(join(root, 'profile.json'), 'utf8');
  assert(!saved.includes('demo-key') && !saved.includes('示例') && !saved.includes('vendor/chat') && !saved.includes('"maxTokens"'));
  if (encrypted) {
    const secrets = (await fs.readdir(root)).filter(name => name.endsWith('.key'));
    assert.equal(secrets.length, 1);
    assert(!(await fs.readFile(join(root, secrets[0]))).includes('demo-key'));
  }
  await wait(win, `!preferences.open && !preferences.getAnimations().length`);
  const options = `modelList.querySelectorAll('section[data-provider] button.model-option')`;
  const stars = `modelList.querySelectorAll('section[data-provider] button.model-star')`;
  async function menu(firstId = 'local-fixture', count = 2) {
    // The topic notification can precede persistence of the global default.
    await wait(win, '!runMode.disabled');
    await run('runMode.click()');
    await wait(win, `modelPicker.matches(':popover-open') && !modelPicker.getAnimations().length && document.activeElement === modelSearch`);
    assert(await run(`(() => {
      const menu = modelPicker.getBoundingClientRect(), anchor = runMode.getBoundingClientRect();
      return !onlineChoice.hidden && onlineChoice.textContent === ${JSON.stringify(firstId)} &&
        onlineChoice.closest('section').dataset.provider === '${baseUrl}' && ${options}.length === ${count} && ${stars}.length === ${count} &&
        !modelList.textContent.includes('vendor/chat') && menu.bottom <= anchor.top && menu.left >= 0 && menu.top >= 0 &&
        Math.abs(menu.right - anchor.right) < 2 && !preferences.open && !modelPicker.querySelector('input:not([type=search])');
    })()`), '轻选菜单未对齐模型按钮或候选不符');
  }
  async function choose(button) {
    await menu();
    assert(await run(`${button}.ariaPressed === 'false'`));
    await run(`${button}.click()`);
    await wait(win, `!runMode.disabled && !modelPicker.matches(':popover-open') && ${button}.ariaPressed === 'true'`);
  }
  await send('第一问');
  await wait(win, `chatMessages.querySelector('.assistant .message-activity')?.getClientRects().length &&
    chatMessages.querySelector('.assistant .message-activity').textContent === '等待模型回复'`);
  await run(`window.firstBubble = chatMessages.querySelector('.assistant .message-activity').closest('.message-item')`);
  releaseThinking.resolve();
  await wait(win, `firstBubble.querySelector('.message-activity')?.textContent === '正在思考'`);
  assert(await run(`firstBubble.isConnected && !firstBubble.textContent.includes('PRIVATE_REASON') &&
    !firstBubble.querySelector('.reply-wait')?.getClientRects().length`));
  releaseFirstText.resolve();
  await wait(win, `chatMessages.textContent.includes('第一段') && document.querySelector('#status').dataset.phase === 'running'`);
  assert(await run(`firstBubble.isConnected && firstBubble.textContent.includes('第一段') && !firstBubble.querySelector('.reply-wait, .message-activity')`));
  first.resolve();
  await idle();
  await wait(win, `usageText.textContent.includes('31') && usageText.textContent.includes('缓存读 0')`);
  assert(await run(`firstBubble.isConnected && firstBubble.textContent.includes('第一段与终稿') && !chatMessages.querySelector('.reply-wait')`));
  await run('delete window.firstBubble');
  console.log('PASS delayed first byte / visible waiting bubble / same node through final');
  await choose('offlineChoice');
  await send('LOCAL-ONLY-SECOND');
  await idle();
  assert.equal(requests.length, 1);
  assert(await run(`chatMessages.textContent.includes('离线回声 · LOCAL-ONLY-SECOND') && usageRow.hidden`));
  await choose('onlineChoice');
  await fs.writeFile(role, '角色乙');
  assert(saved.includes('local-fast'));
  const scope = JSON.stringify(topic.scope);
  const selectFast = `foldModel.select(${scope},{provider:'${baseUrl}',modelId:'local-fast',reasoningEffort:null})`;
  assert((await run(selectFast.replace('local-fast','not-granted'))).error);
  assert((await run(selectFast.replace('null', "'invalid'"))).error);
  await menu();
  assert(await run(`${options}[0] === onlineChoice && ${options}[1].textContent === 'local-fast'`));
  await run(`${stars}[1].click()`);
  assert(await run(`modelPicker.matches(':popover-open') && runMode.innerText === 'local-fixture' && onlineChoice.ariaPressed === 'true' &&
    ${options}[0].textContent === 'local-fast' && ${options}[1] === onlineChoice && ${stars}[0].ariaPressed === 'true'`));
  await run(`modelSearch.value='FAST'; modelSearch.dispatchEvent(new Event('input'))`);
  assert(await run(`onlineChoice.hidden && modelList.querySelectorAll('button.model-option:not([hidden])').length === 1 &&
    [...${stars}].filter(button => button.getClientRects().length).length === 1`));
  await run(`modelSearch.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await wait(win, `runMode.innerText === 'local-fast'`);
  await choose(`document.querySelector('[data-effort="high"]')`);
  await wait(win, `runMode.innerText === 'local-fast · 高'`);
  await send('第二问');
  await idle();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert(requests.every(r => r.authorized && !JSON.stringify(r).includes('LOCAL-ONLY')));
  assert.equal(requests[0].model, 'local-fixture');
  assert(!Object.hasOwn(requests[0], 'reasoning_effort'));
  assert.equal(requests[1].model, 'local-fast');
  assert.equal(requests[1].reasoning_effort, 'high');
  console.log('PASS model catalog / search / default omitted / local-fast reasoning_effort=high');
  assert.match(requests[0].messages[0].content, /^角色甲 · (?!.*\{\{).+/);
  assert.equal(requests[1].messages[0].content, '角色乙');
  assert.deepEqual(requests[1].messages.map(m => m.role), ['system', 'user', 'assistant', 'user']);
  assert.deepEqual(requests[1].messages.slice(1).map(m => m.content), ['第一问', '第一段与终稿', '第二问']);
  const history = await fs.readFile(historyFile, 'utf8');
  assert(!/demo-key|角色甲|角色乙/.test(history));
  await run('toggleInspector.click()');
  await wait(win, `!vcpSidePane.hidden && !vcpSidePane.getAnimations().length`);
  assert(await run(`getComputedStyle(usageText).whiteSpace === 'pre-line'`));
  await run(`topicList.querySelectorAll('button')[1].click()`);
  await idle();
  await wait(win, `runMode.innerText === 'local-fast · 高' && !usageRow.hidden && usageText.textContent === '暂无用量'`);
  const other = registry.listTopics(agent.id)[1];
  const otherFast = selectFast.replace(scope, JSON.stringify(other.scope));
  assert((await run(otherFast.replace('local-fast', 'not-granted'))).error);
  await menu();
  assert(await run(`${options}[0].textContent === 'local-fast' && ${stars}[0].ariaPressed === 'true' && ${options}[1] === onlineChoice && !onlineChoice.closest('[data-pending]')`));
  const arrow = (target, key) => run(`${target}.dispatchEvent(new KeyboardEvent('keydown',{key:'${key}',bubbles:true}))`);
  await arrow('modelSearch', 'ArrowDown');
  assert(await run(`document.activeElement === ${options}[0]`));
  await arrow('document.activeElement', 'ArrowDown');
  assert(await run(`document.activeElement === onlineChoice`));
  await arrow('document.activeElement', 'ArrowUp');
  assert(await run(`document.activeElement === ${options}[0]`));
  await run('onlineChoice.click()');
  await wait(win, `!modelPicker.matches(':popover-open') && runMode.innerText === 'local-fixture'`);
  assert.equal(requests.length, 2);
  await menu();
  await run(`${stars}[0].click()`);
  assert(await run(`modelPicker.matches(':popover-open') && ${options}[0] === onlineChoice && ${options}[1].textContent === 'local-fast' &&
    ${stars}[1].ariaPressed === 'false' && runMode.innerText === 'local-fixture'`));
  await run('offlineChoice.click()');
  await wait(win, `!modelPicker.matches(':popover-open') && runMode.innerText === '离线回声' && usageRow.hidden`);
  await run(`topicList.querySelector('button').click()`);
  await idle();
  await wait(win, `runMode.innerText === 'local-fast · 高' && usageText.textContent.includes('31')`);
  console.log('PASS global model inheritance across topics / favorites / arrows / per-topic offline override / no automatic chat');
  child = await open();
  assert(await js(child, `!offline.hidden && modelId.value === 'local-fixture' && !system.value &&
    modelRows.querySelectorAll('input[type=radio]')[1].checked && reasoningEffort.value === 'high'`));
  const revoked = once(child.webContents, 'destroyed');
  await js(child, 'offline.click()');
  await revoked;
  await wait(win, `runMode.innerText === '离线回声' && usageRow.hidden`);
  assert((await run(`foldModel.select(${JSON.stringify(topic.scope)}, true)`)).error);
  await send('本地');
  await idle();
  assert.equal(requests.length, 2);
  child = await open();
  assert(await js(child, `provider.options.length === 2 && modelRows.childElementCount === 2 && !key.value && !system.value && !document.getElementById('maxTokens')`));
  await js(child, `modelRows.lastElementChild.querySelector('.remove-model').click(); modelId.value='second-model'; contextWindow.value='2097152'`);
  const enabled = once(child.webContents, 'destroyed');
  await submit();
  await enabled;
  await wait(win, `runMode.innerText === 'second-model'`);
  child = await open();
  assert(await js(child, `!offline.hidden && modelId.value === 'second-model' && !key.value`));
  assert(await js(child, `modelSetup.init().then(data => data.current.modelId === 'second-model' && data.current.baseUrl === '${baseUrl}')`));
  await dismiss();
  await fs.writeFile(systemFile, '默认甲 · {{Date}}');
  await send('切换后');
  await idle();
  assert.equal(nativeTurns.length, 1);
  assert.deepEqual(nativeTurns[0].messages.map(m => m.role), ['system', 'user']);
  assert.match(nativeTurns[0].messages[0].content, /^默认甲 · (?!.*\{\{).+/);
  assert.equal(nativeTurns[0].messages[1].content, '切换后');
  const importedRole = '默认乙 {{foreign}} {{plugin::key}}';
  await fs.writeFile(systemFile, importedRole);
  await send('角色刷新');
  await idle();
  assert.equal(nativeTurns.length, 2);
  assert.deepEqual(nativeTurns[1].messages.map(m => m.content), [importedRole, '切换后', '第一段与终稿', '角色刷新']);
  await fs.writeFile(systemFile, '默认乙');

  const note = join(root, 'note.md'), memo = join(root, 'memo.txt');
  await fs.writeFile(note, 'NOTE_SNAPSHOT');
  await fs.writeFile(memo, 'exclude OMIT_THIS\nwhale RECALL_MATCH');
  let cancelPick = true;
  dialog.showOpenDialog = async (_, options) => cancelPick ? { canceled: true, filePaths: [] } :
    { canceled: false, filePaths: [options.title.includes('关键词') ? memo : note] };
  const noModelDialog = dialog.showMessageBox;
  async function change(id, label) {
    await js(child, `document.getElementById('${id}').click()`);
    await wait(child, `!setup.inert && !document.getElementById('error').textContent && document.getElementById('${id}').textContent.includes('${label}')`);
  }
  child = await open();
  assert(await run('!window.foldModel.note && !window.foldModel.recall'));
  await change('noteAccess', '选择');
  assert(await js(child, `!sourceInfo.textContent`));
  cancelPick = false;
  await change('noteAccess', '移除');
  await change('recallAccess', '移除');
  dialog.showMessageBox = noModelDialog;
  await js(child, "document.querySelector('#apply').click()");
  await wait(win, '!preferences.open');
  await fs.writeFile(note, 'MODIFIED_NO_SEND');
  await fs.writeFile(memo, 'whale MODIFIED_NO_SEND');
  await send('whale');
  await idle();
  await wait(win, `usageText.textContent.includes('输入 43') && usageText.textContent.includes('缓存读 4') && usageText.textContent.includes('请求 2 · 读取 1')`);
  assert.equal(nativeTurns.length, 4);
  assert.equal(nativeTurns[2].tools[0].function.name, 'read_note');
  assert.match(nativeTurns[2].messages.at(-1).content, /RECALL_MATCH/);
  assert.equal(nativeTurns[3].messages.at(-2).reasoning_content, 'PRIVATE_HOP');
  assert.equal(nativeTurns[3].messages.at(-1).tool_call_id, 'read_1');
  assert.match(nativeTurns[3].messages.at(-1).content, /NOTE_SNAPSHOT/);
  assert.doesNotMatch(JSON.stringify(nativeTurns), /OMIT_THIS|MODIFIED_NO_SEND|LOCAL-ONLY/);
  child = await open();
  assert(await js(child, `sourceInfo.textContent.includes('第 2 行')`));
  await change('noteAccess', '选择');
  assert(await js(child, `recallAccess.textContent.includes('移除') && !sourceInfo.textContent.includes('note.md')`));
  await change('recallAccess', '选择');
  await dismiss();
  await send('whale again');
  await idle();
  assert.equal(nativeTurns.length, 5);
  assert.equal(nativeTurns[4].tools, undefined);
  const disk = await fs.readFile(historyFile, 'utf8');
  assert.doesNotMatch(JSON.stringify(nativeTurns[4]) + disk, /RECALL_MATCH|NOTE_SNAPSHOT|PRIVATE_HOP|MODIFIED_NO_SEND/);
  assert.doesNotMatch(disk, /demo-key|默认甲|默认乙/);
  console.log('PASS system.md refresh / scoped note and recall snapshots / two-hop usage / independent revoke / clean next turn');

  child = await open();
  assert(await run('!window.foldModel.vcp && !window.foldModel.forget'));
  await js(child, "materials.open=true; diarySettings.open=true; diaryPort.value='" + server.address().port +
    "'; diaryName.value='synthetic'; diaryToken.value='fixture-read'; diaryAccess.click()");
  await wait(child, "!setup.inert && !document.getElementById('error').textContent && recallAccess.textContent.includes('断开日记') && !diaryToken.value");
  assert.equal(queries.length, 0);
  await js(child, "document.querySelector('#apply').click()");
  await wait(win, '!preferences.open');
  await send('whale vcp');
  await idle();
  assert.equal(nativeTurns.length, 6);
  assert.equal(nativeTurns[5].tools, undefined);
  assert.deepEqual(queries, [{ query: 'whale vcp', diaries: ['synthetic'], k: 3, associate: false }]);
  assert.match(nativeTurns[5].messages.at(-1).content, /DIARY_PRIVATE/);
  assert.doesNotMatch(JSON.stringify(nativeTurns), /fixture-read/);
  child = await open();
  assert(await js(child, "sourceInfo.textContent.includes('命中 1 条') && !diaryToken.value"));
  dialog.showMessageBox = async (_, opts) => {
    assert(opts.detail.includes(baseUrl) && opts.detail.includes('second-model') && opts.detail.includes('星野 · 随想录'));
    return { response: 1 };
  };
  await js(child, "document.getElementById('forget').click()");
  await wait(child, "!setup.inert && !diarySettings.hidden && !sourceInfo.textContent");
  dialog.showMessageBox = noModelDialog;
  await dismiss();
  assert.doesNotMatch(await fs.readFile(historyFile, 'utf8'), /DIARY_PRIVATE|fixture-read/);
  console.log('PASS VCP one query, scoped authorization and isolation');

  // A fresh grant starts with no successful history; length must not create any either.
  child = await open();
  assert(await js(child, `!system.value && !sourceInfo.textContent && contextWindow.value === '2097152'`));
  assert(await submit());
  await wait(win, `!preferences.open && runMode.innerText === 'second-model'`);
  // Same session, one initial 503 retry only, no fabricated assistant or private fields.
  const checkFailure = async (question, label) => {
    await send(question);
    if (question === '服务不可用') await wait(win, `chatMessages.querySelector('.message-activity')?.textContent === '服务暂不可用，准备重试'`);
    await idle();
    assert(await run(`(() => {
      const row = chatMessages.lastElementChild;
      const hint = row.querySelector('.message-state');
      return row.matches('.user[data-state="failed"]') && hint?.getClientRects().length &&
        hint.innerText.includes(${JSON.stringify(label)}) && !chatMessages.querySelector('.reply-wait') &&
        !chatMessages.textContent.includes('PRIVATE_');
    })()`), label);
    const turn = JSON.parse(await fs.readFile(historyFile, 'utf8')).turns.at(-1);
    assert.equal(turn.status, 'failed');
    assert.equal(turn.user, question);
    assert(!('partial' in turn || 'assistant' in turn || 'failure' in turn));
  };
  await fs.writeFile(systemFile, '');
  await checkFailure('无效角色', '未发送');
  assert.equal(nativeTurns.length, 6);
  await fs.writeFile(systemFile, '默认乙');
  await checkFailure('只有推理', '没有返回正文');
  await checkFailure('不可见字符', '没有返回正文');
  await checkFailure('拒绝参数', '请求参数');
  await checkFailure('服务不可用', '暂时不可用');
  assert.equal(emptyProbes.length, 5);
  assert(emptyProbes.every(p => p.messages.length === 2));
  console.log('PASS preflight / reasoning only / invisible response / 400 / 503 retry / failed turns excluded');
  await send('截断检查');
  await wait(win, `[...chatMessages.querySelectorAll('.message-item.user[data-state="failed"] .message-state')].at(-1)?.textContent.includes('服务端输出已达上限')`);
  await idle();
  assert.equal(nativeTurns.length, 7);
  assert.deepEqual(nativeTurns[6].messages.map(m => m.content), ['默认乙', '截断检查']);
  const partial = `chatMessages.querySelector('.assistant[data-state="failed"] .md-content')?.textContent.trim() === '部分回复' &&
    chatMessages.querySelector('.assistant[data-state="failed"] .message-state').textContent.includes('未完成') &&
    ![...chatMessages.querySelectorAll('.assistant[data-state="completed"]')].some(row => row.textContent.includes('部分回复'))`;
  assert(await run(partial));
  const failed = JSON.parse(await fs.readFile(historyFile, 'utf8')).turns.at(-1);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.partial, '部分回复');
  assert(!Object.hasOwn(failed, 'assistant'));
  assert(await run(`!messageInput.hasAttribute('maxlength')`));
  await send(longQuestion);
  await wait(win, `chatMessages.textContent.includes('长答'.repeat(7000))`);
  await idle();
  assert.equal(nativeTurns.length, 8);
  assert.deepEqual(nativeTurns[7].messages.map(m => m.content), ['默认乙', longQuestion]);
  assert.equal(await run(`Array.from(chatMessages.querySelectorAll('.assistant .md-content')).at(-1).textContent.trim()`), longReply);
  console.log('PASS provider length hint / failed partial only / no failed-turn replay / 12000 question → 14000 answer');
  child = await open();
  assert(await js(child, `!offline.hidden && modelId.value === 'second-model' && !key.value`));
  await dismiss();
  assert(!win.contentView.children.includes(child));
  // Hold only this synthetic topic's first commit until main-frame navigation has revoked the model.
  const { syncBuiltinESMExports } = require('node:module');
  const { rename } = fs;
  const writing = Promise.withResolvers(), release = Promise.withResolvers();
  fs.rename = async (from, to) => {
    if (to === historyFile) {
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
  const refreshed = JSON.parse(await fs.readFile(historyFile, 'utf8')).turns.filter(t => t.user === '保存中刷新');
  assert.deepEqual(refreshed.map(t => t.status), ['cancelled']);
  assert(!Object.hasOwn(refreshed[0], 'assistant'));
  assert.equal(requests.length, 2);
  assert.equal(nativeTurns.length, 8);
  console.log('PASS reload during begin → cancelled once, no POST or offline reply');
  if (encrypted) {
    await wait(win, `runMode.innerText === 'second-model'`);
    await menu('second-model', 1);
    await run('offlineChoice.click()');
    await wait(win, `!modelPicker.matches(':popover-open') && runMode.innerText === '离线回声'`);
  }
  await send('重载');
  await idle();
  assert.equal(requests.length, 2);
  assert.equal(nativeTurns.length, 8);
  assert(await run("chatMessages.textContent.includes('长答'.repeat(7000))"), 'long answer lost on reload');
  // A long turn can push the failed row outside VChat's live DOM window.
  const cold = await run(`(() => {
    const row = chatMessages.querySelector('.assistant[data-state="failed"]');
    if (!row) throw new Error('Missing failed row after reload');
    const evicted = row.dataset.vcpDomEvicted === 'true';
    row.scrollIntoView({ block: 'center', behavior: 'instant' });
    return evicted;
  })()`);
  console.log('Reloaded failed row: cold shell =', cold);
  await wait(win, partial);
  assert(await run(partial), 'failed partial lost on reload');
  assert(await run(`chatMessages.textContent.includes('离线回声 · 重载')`));
  await run(`createAgent.click(); entryName.value='123'; saveEntry.click()`);
  await wait(win, `currentChatAgentName.textContent === '123' && !directoryEditor.open`);
  await run(`messageInput.value='本助手第一问'; messageInput.dispatchEvent(new Event('input'))`);
  assert(await run(`!topicList.childElementCount && !modelTab.disabled && !artTab.disabled && modelPanel.hidden`), '空助手缺少模型设置');
  child = await open();
  assert(await js(child, `modelRows.childElementCount===1 && modelId.value==='second-model' && contextWindow.value==='2097152' && !key.value`));
  await js(child, `modelId.value='local-fixture'; addModel.click(); modelRows.lastElementChild.querySelector('.model-id').value='local-fast';
    modelRows.lastElementChild.querySelector('input[type=radio]').click(); reasoningEffort.value='high';
    modelRows.firstElementChild.querySelector('input[type=radio]').click()`);
  assert(await submit());
  await wait(win, `!preferences.open && !topicList.childElementCount && !preferences.getAnimations().length && runMode.innerText === 'local-fixture'`);
  await wait(win, `!runMode.disabled && onlineChoice.textContent === 'local-fixture'`);
  // Selecting the primary variant without a scope used to pass UI-only fields
  // into createModelProfile. Exercise the effort picker before the first send.
  assert(await run(`runMode.click(); document.querySelector('[data-effort="low"]').click(); sendMessageBtn.disabled && runMode.disabled`));
  await wait(win, `!runMode.disabled && runMode.title.includes('思考强度：低')`);
  await run(`runMode.click(); document.querySelector('[data-effort="default"]').click()`);
  await wait(win, `!runMode.disabled && !sendMessageBtn.disabled && runMode.innerText === 'local-fixture'`);
  {
    await wait(win, `runMode.innerText === 'local-fixture'`);
    await run(`runMode.click(); ${options}[1].click()`);
    await wait(win, `!runMode.disabled && !modelPicker.matches(':popover-open') && runMode.innerText === 'local-fast · 高'`);
    child = await open('runMode.click(); manageModels.click()');
  }
  assert(await js(child, `document.getElementById('agent').textContent === '123' && !offline.hidden && !key.value && !system.value &&
    modelRows.querySelectorAll('input[type=radio]')[1].checked && modelRows.querySelectorAll('.model-id')[1].value === 'local-fast'`));
  await js(child, `modelRows.lastElementChild.querySelector('.remove-model').click()`);
  assert(await js(child, `reasoningEffort.value === '' && modelRows.firstElementChild.querySelector('input[type=radio]').checked`),
    '删除选中模型应恢复首个模型的参数');
  assert(await js(child, `!titleOption.hidden && !suggestTitle.checked && document.getElementById('topic').textContent.includes('新对话')`));
  await js(child, `key.value='demo-key'; document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);
  await wait(win, `!preferences.open && !topicList.childElementCount && runMode.innerText === 'local-fast · 高'`);
  assert.equal(requests.length, 2);
  child = await open('runMode.click(); manageModels.click()');
  assert(await js(child, `!key.value && !suggestTitle.checked`));
  await js(child, `baseUrl.value='${baseUrl}'; modelId.value='fresh-model'; modelRows.querySelector('input[type=radio]').click()`);
  if (encrypted) {
    assert(await js(child, `!key.required && !key.value && !forgetKey.hidden && !document.body.innerText.includes('demo-key')`));
    await js(child, `document.querySelector('#apply').click()`);
  } else assert(await submit());
  await wait(win, `!preferences.open && runMode.innerText === 'fresh-model' && !sendMessageBtn.disabled`);
  assert(await run(`topicList.childElementCount === 0 && messageInput.value === '本助手第一问' && !chatMessages.childElementCount`));
  await run('sendMessageBtn.click()');
  await wait(win, `chatMessages.querySelector('.assistant[data-state="completed"]')`);
  await idle();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].model, 'fresh-model');
  assert.deepEqual(requests[2].messages.map(m => m.content), [defaultRole('123'), '本助手第一问']);
  assert(await run(`topicList.childElementCount === 1 && chatMessages.querySelectorAll('.assistant').length === 1 && chatMessages.textContent.includes('第一段与终稿')`));
  await wait(win, `topicName.textContent === '本助手第一问'`);
  assert.equal(requests.length, 3);
  await run(`quickNewTopicBtn.click(); messageInput.value='鲸鱼为何迁徙'; messageInput.dispatchEvent(new Event('input'))`);
  assert(await run(`!directoryEditor.open && topicList.childElementCount === 2 && !runMode.disabled && runMode.innerText === 'fresh-model' && !chatMessages.childElementCount &&
    topicList.querySelector('.active [aria-current]')?.title === '新话题' && topicName.textContent === '新话题'`));
  child = await open(`runMode.click(); manageModels.click()`);
  assert(await js(child, `modelId.value === 'fresh-model' && !offline.hidden && !key.value && !system.value`));
  assert(await js(child, `!titleOption.hidden && !suggestTitle.checked && titleOption.textContent.includes('可能计费')`));
  await js(child, `suggestTitle.click(); baseUrl.value=''; baseUrl.dispatchEvent(new Event('input'))`);
  assert(await js(child, `!suggestTitle.checked && key.required && forgetKey.hidden`));
  await js(child, `baseUrl.value='${baseUrl}'; baseUrl.dispatchEvent(new Event('input')); suggestTitle.click()`);
  if (encrypted) {
    await js(child, 'forgetKey.click()');
    await wait(child, 'key.required && forgetKey.hidden');
    assert(!(await fs.readdir(root)).some(name => name.endsWith('.key')));
    console.log('PASS encrypted key / reload / blank reuse / address isolation / forget');
  }
  await js(child, `baseUrl.value='${baseUrl}'; modelId.value='new-model'; document.getElementById('system').value='仅限聊天模板'`);
  await submit();
  await wait(win, `!preferences.open && runMode.innerText === 'new-model' && !sendMessageBtn.disabled`);
  assert(await run(`topicList.childElementCount === 2 && messageInput.value === '鲸鱼为何迁徙'`));
  await run('sendMessageBtn.click()');
  await wait(win, `topicName.textContent === '第一段与终稿' && chatMessages.querySelector('.assistant[data-state="completed"]')`);
  assert.equal(requests.length, 5);
  assert.deepEqual(requests[3].messages.map(m => m.content), ['仅限聊天模板', '鲸鱼为何迁徙']);
  assert.equal(requests[4].model, 'new-model');
  assert.equal(requests[4].messages.length, 2);
  assert.match(requests[4].messages[0].content, /标题/);
  assert.equal(requests[4].messages[1].content, '鲸鱼为何迁徙');
  assert(await run(`chatMessages.querySelectorAll('.assistant').length === 1 && topicList.lastElementChild.textContent.includes('第一段与终稿')`));
  console.log('PASS new draft / local first sentence / opt-in first-question title / no duplicate bubble');
  await send('模拟断流');
  await wait(win, `chatMessages.querySelector('.assistant[data-state="running"]')?.textContent.includes('尾部')`);
  await run(`window.partialBubble = chatMessages.lastElementChild; void 0`);
  breakStream.resolve();
  await idle();
  const kept = `chatMessages.querySelectorAll('.assistant[data-state="failed"]').length === 1 &&
    chatMessages.querySelector('.assistant[data-state="failed"] .md-content').textContent.includes('海'.repeat(9000) + '尾部') &&
    chatMessages.querySelector('.assistant[data-state="failed"] .message-state').textContent.includes('未完成')`;
  assert(await run(`partialBubble === chatMessages.lastElementChild && ${kept}`));
  await send('继续验证');
  await wait(win, `chatMessages.querySelectorAll('.assistant[data-state="completed"]').length === 2`);
  await idle();
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /模拟断流|保留片段|尾部/);
  await run(`(() => {
    const gaps = [];
    let last, handle, writes = 0;
    const observe = new MutationObserver(() => {
      if (chatMessages.lastElementChild?.matches('.assistant[data-state="running"]')) writes++;
    });
    observe.observe(chatMessages, { subtree: true, childList: true, characterData: true });
    function tick(t) {
      if (last !== undefined) gaps.push(t - last);
      last = t;
      handle = requestAnimationFrame(tick);
    }
    handle = requestAnimationFrame(tick);
    window.finishStreamSample = () => {
      observe.disconnect(); cancelAnimationFrame(handle); gaps.sort((a,b) => a-b);
      return { writes, frames: gaps.length, gapP95: gaps[Math.floor(gaps.length * .95)], max: gaps.at(-1) };
    };
  })()`);
  await send('高频流');
  await wait(win, `chatMessages.lastElementChild?.matches('.assistant[data-state="completed"]') && chatMessages.lastElementChild.textContent.includes('完毕')`);
  await idle();
  const sample = await run('finishStreamSample()');
  assert(sample.writes > 0, '高频回复不能等终稿才显示');
  assert.equal(await run(`chatMessages.lastElementChild.querySelector('.md-content').textContent.replaceAll('\\n','')`),
    burst.join('').replaceAll('\n', '') + '完毕');
  console.log('PASS SSE burst', { pieces: burst.length, ...sample });
  const reloaded = once(win.webContents, 'did-finish-load');
  win.reload();
  await reloaded;
  await idle();
  await run(`agentList.lastElementChild.querySelector('button').click(); topicList.lastElementChild.querySelector('button').click()`);
  await wait(win, kept);
  assert.equal(requests.length, 8);
  console.log('PASS SSE EOF / >8192 visible / same bubble / no replay / reload');
  console.log('PASS H2: trusted setup / cancel / SSE / usage / scoped history / template refresh / revoke / reload / empty agent grant / first draft');
  const ref = join(root, 'TVStxt', 'Ref.txt');
  await fs.mkdir(join(root, 'TVStxt'));
  await fs.writeFile(ref, '潮汐记录 RAG-A\n\n灯塔坐标 FC-B\n\n绝密段落 PRIVATE-C');
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [ref] });
  child = await open();
  await js(child, `baseUrl.value='${baseUrl}'; baseUrl.dispatchEvent(new Event('input'));
    modelId.value='local-references'; modelRows.querySelector('input[type=radio]').click(); document.getElementById('references').click()`);
  await wait(child, '!retrieval.disabled && !searchReferences.disabled');
  assert(await js(child, `!retrieval.checked && !searchReferences.checked && !document.getElementById('system').value`));
  await js(child, `retrieval.click(); searchReferences.click()`);
  await submit();
  await wait(win, `!preferences.open && runMode.innerText === 'local-references'`);
  await send('潮汐');
  await idle();
  assert.equal(referenceTurns.length, 2);
  const [query, follow] = referenceTurns;
  assert.equal(query.tools[0].function.name, 'search_local_references');
  assert.match(query.messages.at(-1).content, /RAG-A/);
  assert.doesNotMatch(JSON.stringify(query), /FC-B|PRIVATE-C|Ref.txt/);
  assert.equal(follow.messages.at(-1).role, 'tool');
  assert.equal(follow.messages.at(-1).tool_call_id, 'call_moon');
  assert.match(follow.messages.at(-1).content, /FC-B/);
  assert.doesNotMatch(JSON.stringify(follow), /PRIVATE-C|Ref.txt/);
  assert(await run(`chatMessages.textContent.includes('检索完成') && !chatMessages.querySelector('.message-activity')`));
  await send('再见');
  await idle();
  assert.equal(referenceTurns.length, 3);
  assert.doesNotMatch(JSON.stringify(referenceTurns.at(-1)), /RAG-A|FC-B|PRIVATE-C|call_moon/);
  console.log('PASS reference selection / current turn RAG / native search + follow-up / no replay');

  assert.equal((await fs.readdir(root)).some(name => name.endsWith('.key')), encrypted);
  child = await open();
  assert(await js(child, `!key.required && !key.value && key.placeholder.includes('留空沿用') &&
    !forgetKey.hidden && !document.body.innerText.includes('demo-key')`));
  assert(await js(child, `modelSetup.init().then(data => !JSON.stringify(data).includes('demo-key'))`));
  assert(await js(child, `modelSetup.discover('http://127.0.0.1:1/v1', null).then(data => !!data.error)`));
  const beforeLookup = listings.length;
  await js(child, 'discover.click()');
  await wait(child, '!catalog.hidden');
  assert.equal(listings.length, beforeLookup + 1);
  assert.equal(listings.at(-1)[1], 'Bearer demo-key');
  await js(child, `discover.click(); document.querySelector('#apply').click()`);
  await wait(win, '!preferences.open');
  assert.equal(referenceTurns.length, 3, '保存设置不能发起对话');
  child = await open();
  assert(await js(child, `!key.required && !key.value && !forgetKey.hidden`));
  await js(child, 'forgetKey.click()');
  await wait(child, 'forgetKey.hidden && key.required && !setup.inert');
  assert(await js(child, 'modelSetup.init().then(d => !d.active && !d.temporary.length && !d.savedKeys.length)'));
  await js(child, 'offline.click()');
  await wait(win, `!preferences.open && runMode.innerText === '离线回声'`);
  child = await open();
  assert(await js(child, `key.required && !key.value && forgetKey.hidden`));
  await js(child, `modelSetup.close()`);
  await wait(win, '!preferences.open');
  console.log('PASS automatic persistence / discovery / blank reuse / forget');
}

app.whenReady().then(async () => {
  // Windows TEMP may use an 8.3 alias; the profile store requires a canonical root.
  const dir = await fs.realpath(app.getPath('userData'));
  if (app.commandLine.hasSwitch('seed-test-key')) {
    const { modelKeys } = await import('../desktop/model-keys.mjs');
    const { openProfileStore } = await import('../runtime/profile-store.mjs');
    const baseUrl = `http://127.0.0.1:${Number(app.commandLine.getSwitchValue('seed-test-key'))}/v1`;
    await (await openProfileStore(dir)).save({ config: { baseUrl, modelId: 'local-slow', contextWindow: 8192 },
      models: [{ baseUrl, modelId: 'local-fast', contextWindow: 32000, temperature: 0.25 }], aliases: ['legacy'] });
    await modelKeys(dir, require('electron').safeStorage).save(baseUrl, 'demo-key');
    return;
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const root = join(dir, 'synthetic');
  await exercise(root);
  const { safeStorage } = require('electron');
  const { modelKeys } = await import('../desktop/model-keys.mjs');
  const keys = modelKeys(root, safeStorage);
  if (keys.available()) {
    const url = `http://127.0.0.1:${server.address().port}/v1`;
    const { spawn } = require('node:child_process');
    const profile = await fs.mkdtemp(join(dir, 'restart-'));
    const scratch = await fs.mkdtemp(join(dir, 'chat-'));
    for (const args of [[__filename, `--user-data-dir=${profile}`, `--seed-test-key=${server.address().port}`],
      [join(__dirname, 'live-model.cjs'), `--user-data-dir=${scratch}`, `--fixture=${profile}`, `--service=${url}`, '--model=local-fast']]) {
      const child = spawn(process.execPath, args, { stdio: 'inherit' });
      const [code] = await once(child, 'exit');
      assert.equal(code, 0);
    }
    assert.equal(requests.length, 9);
    const last = requests.at(-1);
    assert(last.authorized && last.model === 'local-fast');
    assert.equal(last.temperature, 0.25);
    assert.equal(last.messages.length, 2);
    assert.equal(last.messages[0].content, defaultRole('隔离实测'));
    assert.match(last.messages[1].content, /月下潮汐/);
    console.log('PASS second Electron process / exactly one synthetic request / isolated template and history');
  }
}).then(() => app.quit(), error => { console.error(error); app.exit(1); });
