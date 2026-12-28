'use strict';
// The server withholds each next delta until the last one has reached an actual
// Chromium frame. A buffered response or a final-only typewriter cannot pass.
const runSmoke = require('./run-smoke.cjs');
if (!process.versions.electron) {
  const { shots } = require('node:util').parseArgs({ options: { shots: { type: 'string' } } }).values;
  if (shots !== undefined && (!shots || !require('node:fs').statSync(shots).isDirectory())) throw Error('Invalid --shots directory');
  const args = shots ? ['--shots=' + require('node:path').resolve(shots)] : [];
  return runSmoke(__filename, { prefix: 'tf-paint-', args });
}
const { app } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFile, realpath } = require('node:fs/promises');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { openWindow } = require('../desktop/main.cjs');

let stage = 'Electron startup';
const localResources = new Set();
const rendererErrors = [];
// A stalled animation frame or navigation must not hang the test process.
const watchdog = setTimeout(() => {
  console.error('Fold renderer stalled during', stage);
  app.exit(1);
}, 38000);
watchdog.unref();
app.on('web-contents-created', (_event, wc) => {
  // The isolated test window is intentionally unfocused. Keep its real animation
  // frames running even if another desktop app covers the test display.
  wc.setBackgroundThrottling(false);
  // Electron 44 builds can omit file: loads from Resource Timing.
  // Observe completed imports without replacing the production request filter.
  wc.session.webRequest.onCompleted(({ url, resourceType }) => {
    if (url.startsWith('file:') && ['script', 'stylesheet'].includes(resourceType)) localResources.add(url);
  });
  wc.on('console-message', ({ level, message }) => {
    if (level !== 'error') return;
    const error = stage + ' / ' + message.slice(0, 350);
    rendererErrors.push(error);
    console.error('Renderer:', error);
  });
});

const frame = (delta, finish_reason = null) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta, finish_reason }],
}) + '\n\n';
const finish = (res, content) => res.end(frame({ content }, 'stop') + 'data: [DONE]\n\n');

// A fresh, isolated profile is configured through the production model panel.
async function configure(run, baseUrl) {
  stage = 'model configuration';
  const ready = once(app, 'web-contents-created', { signal: AbortSignal.timeout(10000) });
  await run('nextUiAccountSettingsBtn.click(); modelTab.click()');
  const [, form] = await ready;
  await run(`Promise.all(preferences.getAnimations().map(a => a.finished.catch(() => {}))).then(() => true)`);
  if (form.isLoadingMainFrame() || !form.getURL()) await once(form, 'did-finish-load', { signal: AbortSignal.timeout(10000) });
  await form.executeJavaScript(`(async () => {
    const end = performance.now() + 8000;
    while (document.querySelector('#apply')?.disabled !== false) {
      if (performance.now() >= end) throw Error('model panel unavailable');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    baseUrl.value = ${JSON.stringify(baseUrl)};
    baseUrl.dispatchEvent(new Event('input'));
    modelId.value = 'synthetic-stream';
    key.value = 'loopback-only';
    document.querySelector('#apply').click();
    if (key.value) throw Error('not submitted: ' + [...document.querySelectorAll('input:invalid')].map(el => el.id));
  })()`);
  if (!form.isDestroyed()) {
    try { await once(form, 'destroyed', { signal: AbortSignal.timeout(4500) }); }
    catch { throw Error('setup: ' + await form.executeJavaScript(`document.querySelector('#error').textContent`)); }
  }
}

// Check the glyphs, not just the presence of a row, placeholder or DOM mutation.
function painted(container, word) {
  if (!container?.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let n; (n = walker.nextNode());) {
    const at = n.data.indexOf(word);
    if (at === -1) continue;
    const range = document.createRange();
    range.setStart(n, at);
    range.setEnd(n, at + word.length);
    for (const r of range.getClientRects()) {
      if (r.width && r.height && n.parentElement.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) return true;
    }
  }
  return false;
}

async function assertMainWindow(win, run) {
  assert.equal(win.webContents.getURL(), require('node:url').pathToFileURL(join(__dirname, '..', 'main.html')).href);
  assert(await run(`document.querySelector('#nextUiTopbar .next-ui-tab-strip #nextUiHomeTab[role=tab][aria-selected=true][aria-controls=nextUiMainPanel]') !== null &&
    nextUiMainPanel.contains(chatMessages) && chatMessages.dataset.chatSurface === 'interactive' &&
    chatMessages.dataset.renderer === 'vchat' && chatMessages.getAttribute('aria-live') === 'polite'`));
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('#sidebar .sidebar-tabs .sidebar-tab-button'), el => el.dataset.tab)`), ['agents', 'topics', 'settings']);
  const resources = new Set(await run(`performance.getEntriesByType('resource').map(entry => entry.name)`));
  const urls = path => new URL(path, win.webContents.getURL()).href;
  if (!resources.size) for (const url of localResources) resources.add(url);
  for (const name of ['fold/main.mjs', 'fold/renderer.mjs', 'style.css', 'modules/messageRenderer.js',
    'modules/renderer/mainChatComposition.js', 'modules/renderer/mainChatThemeOwner.js',
    'modules/renderer/streamManager.js', 'modules/chat/chatSurface.js', 'modules/chat/chatDomRenderer.js']) {
    assert(resources.has(urls(name)), 'missing upstream dependency ' + name);
  }
  assert(!resources.has(urls('desktop/vchat/render/index.mjs')) && !localResources.has(urls('desktop/vchat/render/index.mjs')), 'legacy renderer loaded');
  console.log('PASS root main.html, upstream navigation and interactive ChatSurface');
}

async function capture(win, run, mode) {
  const shots = app.commandLine.getSwitchValue('shots');
  if (!shots) return;
  await run(`document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))`);
  assert(await run(`!preferences.open && !document.querySelector('dialog:modal, input[type=password]') &&
    !document.body.innerText.includes('loopback-only') && !chatMessages.innerText.includes('TRACE_')`));
  const png = (await win.webContents.capturePage()).toPNG();
  assert(png.length > 1024, 'empty main window capture');
  await require('node:fs/promises').writeFile(join(shots, 'fold-' + mode + '.png'), png, { flag: 'wx' });
}

async function verifyPresentations(win, run, wait) {
  for (const mode of ['panel', 'immersive', 'messenger', 'bubble']) {
    const option = `#nextUiChatPresentationSwitcher [data-presentation-mode="${mode}"]`;
    await run('nextUiPresentationBtn.click()');
    await wait('open ' + mode, `nextUiPresentationBtn.ariaExpanded === 'true' &&
      !nextUiChatPresentationSwitcher.inert && hit(document.querySelector('${option}'))`);
    await run(`document.querySelector('${option}').click()`);
    await wait('show ' + mode, `nextUiPresentationBtn.ariaExpanded === 'false' && nextUiChatPresentationSwitcher.inert &&
      document.body.classList.contains('chat-presentation-${mode}') &&
      messageMode.value === '${mode === 'bubble' ? 'default' : mode}' &&
      nextUiChatPresentationSwitcher.querySelectorAll('[aria-checked=true]').length === 1 &&
      document.querySelector('${option}').ariaChecked === 'true' &&
      painted(body, '映水') && painted(port.querySelector('.user .md-content'), '月色') && panel && !panel.open`);
    await capture(win, run, mode);
  }
  console.log('PASS bubble / panel / immersive / messenger selection, settings sync and visible conversation');
}

async function exercise(server) {
  const { openRegistry } = await import('../runtime/registry.mjs');
  const root = join(await realpath(app.getPath('userData')), 'synthetic');
  const registry = await openRegistry(root);
  const agent = await registry.createAgent('绘制测试');
  const topic = await registry.createTopic(agent.id, '月光');
  await registry.createTopic(agent.id, '远山');
  const file = join(root, `topic-${agent.id}-${topic.id}`, 'history.json');
  stage = 'loading chat window';
  const win = await openWindow(root, undefined, root, runSmoke.testDisplay());
  const run = script => win.webContents.executeJavaScript(script);
  const wait = (name, condition) => {
    stage = name;
    return run(`(async () => {
    const painted = ${painted.toString()};
    function hit(el) {
      if (!el?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
      const r = el.getBoundingClientRect();
      return !!(r.width && r.height && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)));
    }
    const port = document.querySelector('#chatMessages');
    const until = performance.now() + 9000;
    let frames = 0;
    while (performance.now() < until) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const phase = document.querySelector('#status')?.dataset.phase;
      const row = port.querySelector('.assistant:last-child');
      const panel = row?.querySelector('details.reply-reasoning');
      const body = row?.querySelector('.md-content');
      const trace = panel?.querySelector('.reasoning-text');
      if (${condition}) {
        if (++frames === 2) return;
      } else frames = 0;
    }
    throw Error('Timeout ' + ${JSON.stringify(name)} + ' / ' + JSON.stringify({
      mode: runMode.textContent, open: preferences.open, phase: document.querySelector('#status')?.dataset.phase, renderer: port.dataset.renderer,
      rows: [...port.children].map(r => [r.className, r.dataset.state, r.innerText.slice(-120)])
    }));
    })()`);
  };
  let requests = 0;
  async function send(question) {
    stage = 'awaiting local request';
    const next = once(server, 'request', { signal: AbortSignal.timeout(10000) });
    await run(`messageInput.value=${JSON.stringify(question)}; messageInput.dispatchEvent(new Event('input'));
      if (sendMessageBtn.disabled) throw Error('send disabled'); sendMessageBtn.click()`);
    const [req, res] = await next;
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.method, 'POST');
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    assert.doesNotMatch(raw, /TRACE_|reasoning_content/);
    const payload = JSON.parse(raw);
    assert.equal(payload.model, 'synthetic-stream');
    assert.equal(payload.stream, true);
    assert.equal(payload.messages.at(-1).content, question);
    requests++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res;
  }
  const select = name => run(`Array.from(topicList.querySelectorAll('button')).find(b => b.title === ${JSON.stringify(name)}).click()`);
  await wait('startup', `phase === 'idle' && topicList.childElementCount === 2`);
  await assertMainWindow(win, run);
  for (const tab of ['topics', 'agents', 'topics']) {
    const id = tab === 'agents' ? 'tabContentAgents' : 'tabContentTopics';
    const selector = '#sidebar .sidebar-tabs [data-tab=' + tab + ']';
    await wait('click ' + tab, `hit(document.querySelector('${selector}'))`);
    await run(`document.querySelector('${selector}').click()`);
    await wait('sidebar ' + tab, `document.querySelector('${selector}').ariaSelected === 'true' &&
      sidebar.querySelectorAll('.sidebar-tab-content:not([hidden])').length === 1 &&
      ${id}.getAttribute('aria-hidden') === 'false' && hit(${id}.querySelector('li button'))`);
  }
  console.log('PASS sidebar assistant and topic tabs');
  await select('月光');
  await wait('first topic', `phase === 'idle' && topicName.innerText === '月光'`);
  await configure(run, `http://127.0.0.1:${server.address().port}/v1`);
  await wait('model ready', `!preferences.open && runMode.innerText.includes('synthetic-stream')`);

  const res = await send('月色');
  res.write(frame({ reasoning_content: 'TRACE_A' }));
  await wait('folded reasoning', `phase === 'running' && panel && !panel.open &&
    panel.querySelector('summary').getClientRects().length && !painted(trace, 'TRACE_A')`);
  await run(`window.probe = chatMessages.querySelector('.assistant details.reply-reasoning'); probe.querySelector('summary').click()`);
  await wait('first reasoning chunk', `panel === probe && panel.open && painted(trace, 'TRACE_A')`);
  res.write(frame({ reasoning_content: ' <b>TRACE_B</b>' }));
  await wait('live reasoning append', `panel === probe && panel.open && painted(trace, 'TRACE_B') &&
    trace.textContent === 'TRACE_A <b>TRACE_B</b>' && !trace.querySelector('b')`);
  console.log('PASS reasoning collapsed, expanded mid-stream and updated as plain text');

  const pieces = ['月出', '海上', '，潮平。\n\n', '**银光**'];
  for (const part of pieces) {
    res.write(frame({ content: part }));
    const word = part.replaceAll('*', '').trim();
    await wait('live ' + word, `phase === 'running' && port.dataset.renderer === 'vchat' &&
      row?.classList.contains('streaming') && body?.querySelector('.vcp-stream-tail-root') &&
      body.querySelector('.vcp-stream-stable-root') && !body.textContent.includes('TRACE_') &&
      panel === probe && panel.open && painted(body, ${JSON.stringify(word)})`);
  }
  assert(!res.writableEnded);
  finish(res, '映水。');
  await wait('terminal', `phase === 'idle' && row?.dataset.state === 'completed' && !row.classList.contains('streaming') &&
    panel?.open && painted(body, '映水') && body.querySelector('strong')?.innerText === '银光' && !body.textContent.includes('TRACE_')`);
  await run(`delete window.probe`);
  console.log('PASS native VChat stable/tail DOM and', pieces.length, 'gated body updates before finish');
  await select('远山');
  await wait('empty second topic', `phase === 'idle' && !port.querySelector('.assistant, .user, .reply-reasoning')`);
  await select('月光');
  await wait('replay', `phase === 'idle' && port.querySelectorAll('.assistant').length === 1 && painted(body, '映水') && panel && !panel.open`);
  await verifyPresentations(win, run, wait);
  const empty = await send('无正文');
  empty.write(frame({ reasoning_content: 'TRACE_ONLY' }));
  // Force a real transient row before the invisible answer, so removal cannot
  // be skipped by a same-frame initial + terminal snapshot.
  await wait('pending empty reply', `phase === 'running' && panel && !panel.open &&
    port.querySelectorAll('.assistant').length === 2 && hit(panel.querySelector('summary'))`);
  finish(empty, '\u200b\u2060');
  await wait('empty reply', `phase === 'idle' && port.querySelectorAll('.assistant').length === 1 &&
    painted(port.querySelector('.user[data-state="failed"] .message-state'), '没有返回正文') &&
    !port.querySelector('.reply-wait, .streaming')`);
  const disk = await readFile(file, 'utf8');
  assert.doesNotMatch(disk, /TRACE_|reasoning/);
  const { turns } = JSON.parse(disk);
  assert.equal(requests, 2);
  assert.deepEqual(turns.map(t => t.status), ['completed', 'failed']);
  assert.equal(turns[0].assistant, pieces.join('') + '映水。');
  assert(!('assistant' in turns[1] || 'partial' in turns[1]));
  assert(![...localResources].some(url => url.endsWith('/desktop/vchat/render/index.mjs')), 'legacy renderer imported late');
  const closed = once(win, 'closed');
  win.close();
  await closed;
  assert.deepEqual(rendererErrors, [], 'renderer emitted errors');
  console.log('PASS topic round-trip, empty reply feedback, clean history and replay');
  clearTimeout(watchdog);
}

app.whenReady().then(async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await exercise(server); }
  finally { server.close(); server.closeAllConnections(); }
}).then(() => app.quit(), error => { console.error('Failure during', stage, error); app.exit(1); });
