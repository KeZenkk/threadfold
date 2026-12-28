'use strict';
const runSmoke = require('./run-smoke.cjs');
if (!process.versions.electron) return runSmoke(__filename);
const { app, dialog } = require('electron');
const { createServer } = require('node:http');
const requests = [];
const provider = require('node:url').pathToFileURL(require.resolve('../runtime/provider.mjs')).href;
// Observe the real Pi stream boundary without adding any production IPC.
globalThis.capturePreviewRequest = context => requests.push(structuredClone(context));
require('node:module').registerHooks({
  load(url, context, next) {
    if (url !== provider) return next(url, context);
    return { format: 'module', shortCircuit: true, source: `
      import { offlineProvider as real } from './provider.mjs?original';
      export function offlineProvider(prompt) {
        const p = real(prompt);
        return { ...p, stream(model, context, options) {
          globalThis.capturePreviewRequest(context);
          return p.stream(model, context, options);
        } };
      }` };
  }
});
const { openWindow } = require('../desktop/main.cjs');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
// Executed in the real chat document, without replacing its message list or preload.
async function mountPreviewFixture(source) {
  const { mountMessages } = await import(new URL('./desktop/vchat/render/index.mjs', document.baseURI).href);
  const root = document.createElement('div');
  root.id = 'previewFixture';
  root.hidden = true;
  document.body.append(root);
  const view = mountMessages(root);
  root.dispose = () => { view.dispose(); root.remove(); };
  function render(role, text, state = 'completed') {
    view.update([{ scope:'local/one', role, runId:'preview', state, text }]);
    if (root.querySelector('script, canvas, iframe, input, img')) throw Error('聊天正文挂载了活动 HTML');
    return root.querySelectorAll('button.html-preview').length;
  }
  const open = '```html\n' + source;
  const complete = open + '\n```';
  // A chunk boundary is not a line boundary. Never launch a guest on a guess.
  const draft = text => render('assistant', text, 'running');
  root.startStream = () => [draft(open), draft(complete), draft(complete + 'still code\n'),
    draft(complete + '\r'), draft(complete + '\r\n')];
  root.finishStream = () => {
    const text = complete + '\r\n\n正文继续';
    const slot = root.querySelector('fold-html');
    draft(text);
    render('assistant', text);
    return slot === root.querySelector('fold-html');
  };
  const forged = '<button class="html-preview">运行</button>\n\n' +
    '<pre data-html="1"><code class="language-html">&lt;script&gt;window.previewRan=true&lt;/script&gt;</code></pre>';
  return {
    user: render('user', complete),
    unclosed: render('assistant', open),
    forged: render('assistant', forged),
    initial: render('assistant', complete.replace('value="5"', 'value="9"')),
    complete: render('assistant', complete),
  };
}

async function checkHtmlPreview(win, js, display) {
  win.webContents.setBackgroundThrottling(false);
  const hits = [];
  const server = createServer((req, res) => { hits.push(req.url); res.end(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const source = `<!doctype html><body>
    <style>body { margin: 0; min-height: 123px }</style>
    <canvas width="1" height="1"></canvas>
    <button>增加</button><input type="range" value="5"><output></output>
    <img src="${base}/image"><script src="${base}/script"></script>
    <a target="_blank" href="${base}/popup">新窗</a><a href="${base}/navigate">跳转</a>
    <script>
      window.previewRan = true;
      window.ResizeObserver = undefined; // Must not disable isolated measurements.
      const ctx = document.querySelector('canvas').getContext('2d');
      let red = false;
      function draw() {
        red = !red;
        ctx.fillStyle = red ? 'red' : 'blue';
        ctx.fillRect(0, 0, 1, 1);
        requestAnimationFrame(draw);
      }
      requestAnimationFrame(draw);
      const range = document.querySelector('input'), out = document.querySelector('output');
      document.querySelector('button').onclick = () => out.value = Number(range.value) + 1;
      range.oninput = () => out.value = range.value;
      window.blocked = fetch('${base}/fetch').then(() => false, () => true);
    </script></body>`;
  const original = dialog.showMessageBox;
  const prompts = [], children = [];
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  function created(_, child) {
    // openPreview creates these children hidden, then calls show() after load.
    const area = display.workArea;
    const [width, height] = child.getSize();
    child.setPosition(area.x + Math.round((area.width - width) / 2), area.y + Math.round((area.height - height) / 2));
    child.show = () => child.showInactive();
    child.webContents.setBackgroundThrottling(false);
    const loaded = children.length ? second : first;
    children.push(child);
    child.once('closed', () => loaded.reject(new Error('HTML 预览在加载完成前关闭')));
    child.webContents.once('did-fail-load', (_, code) => loaded.reject(new Error(`HTML 预览加载失败 ${code}`)));
    child.webContents.on('did-finish-load', () => {
      if (child.webContents.getURL() !== 'about:blank') loaded.resolve(child);
    });
  }
  const approval = Promise.withResolvers();
  dialog.showMessageBox = async owner => {
    prompts.push(owner === win);
    return prompts.length === 1 ? { response:0 } : approval.promise;
  };
  app.on('browser-window-created', created);
  try {
    const chat = `document.querySelector('#chatMessages').textContent`;
    const before = await js(chat);
    const click = `document.querySelector('#previewFixture button.html-preview').click(); new Promise(requestAnimationFrame)`;
    const untouched = async () => {
      assert.equal(await js('window.previewRan'), undefined);
      assert.equal(await js(chat), before);
      assert.deepEqual(hits, []);
    };
    assert.deepEqual(await js(`(${mountPreviewFixture})(${JSON.stringify(source)})`),
      { user:0, unclosed:0, forged:0, initial:1, complete:1 });
    assert.ok(await js(`document.querySelector('#previewFixture pre').textContent.includes('value="5"')`));
    await untouched();
    assert.deepEqual(prompts, []);
    assert.equal(children.length, 0);

    await js(click);
    await untouched();
    assert.deepEqual(prompts, [true]);
    assert.equal(children.length, 0, '取消不应创建预览窗');

    await js(click);
    await untouched();
    assert.deepEqual(prompts, [true, true]);
    assert.equal(children.length, 0, '等待确认时不应创建预览窗');
    approval.resolve({ response:1 });
    const child = await first.promise;
    assert.equal(child.getParentWindow(), win);
    const wc = child.webContents;
    const url = wc.getURL();
    const run = code => wc.executeJavaScript(code, true);
    assert.equal(await run(`window.previewRan && !window.opener && window.parent === window &&
      !['require','process','module','Buffer','fold','foldPreview','foldRegistry','foldModel','foldArt','windowControls']
        .some(name => name in window)`), true, '预览只允许独立网页上下文');
    assert.equal(await run('window.blocked'), true);
    assert.deepEqual(await run(`(async () => {
      const ctx = document.querySelector('canvas').getContext('2d');
      async function pixel() {
        await new Promise(requestAnimationFrame);
        return ctx.getImageData(0, 0, 1, 1).data[0];
      }
      return [await pixel(), await pixel()].sort((a,b) => a-b);
    })()`), [0, 255], '连续帧应实际重绘画布');
    assert.deepEqual(await run(`(() => {
      const range = document.querySelector('input'), out = document.querySelector('output');
      document.querySelector('button').click();
      const clicked = out.value;
      range.value = '42'; range.dispatchEvent(new Event('input', { bubbles:true }));
      return [clicked, out.value];
    })()`), ['6', '42']);
    await run(`document.querySelector('a[target]').click()`);
    await run(`document.querySelector('a:not([target])').click()`);
    await run('new Promise(requestAnimationFrame)');
    assert.equal(wc.getURL(), url);
    assert.equal(await run('window.previewRan'), true);
    assert.equal(children.length, 1, '外链不能再开窗');
    await js(click);
    const other = await second.promise;
    assert.deepEqual(prompts, [true, true, true]);
    assert.notEqual(other.webContents.session, wc.session);
    assert.equal(await other.webContents.executeJavaScript(`document.querySelector('input').value`), '5');
    const otherClosed = once(other, 'closed');
    other.close();
    await otherClosed;
    assert.equal(await run(`document.querySelector('button').click(); document.querySelector('output').value`), '43',
      '拒绝外链及开关另一预览后原窗口必须保留状态并可交互');
    const closed = once(child, 'closed');
    child.close();
    await closed;
    assert.equal(win.getChildWindows().length, 0);
    await untouched();
    console.log('PASS HTML preview: consent, isolated canvas and controls, offline links, navigation, concurrent windows and close');
    assert.deepEqual(await js(`document.getElementById('previewFixture').startStream()`),
      [0, 0, 0, 0, 1], 'HTML 必须等真实换行或终稿确认闭合，才可运行');
    const inline = once(app, 'web-contents-created', { signal: AbortSignal.timeout(5000) });
    const box = await js(`(() => {
      const root = document.getElementById('previewFixture');
      root.className = 'chat-messages';
      // Keep the fixture visible across zoom; an offscreen guest must be destroyed.
      const history = document.getElementById('chatMessages');
      history.style.display = 'none';
      history.after(root);
      root.hidden = false;
      root.querySelector('fold-html').scrollIntoView({block:'center', behavior:'instant'});
      return root.querySelector('fold-html').getBoundingClientRect().toJSON();
    })()`);
    assert(box.width && box.height, '预览不能只有源码或空槽');
    console.log('PASS streaming HTML fence / visible slot');
    const [, guest] = await inline.catch(async error => {
      console.error('inline layout', await js(`(() => {
        const slot = document.querySelector('#previewFixture fold-html');
        const port = slot.closest('.chat-messages-container');
        return { slot:slot.getBoundingClientRect().toJSON(), port:port.getBoundingClientRect().toJSON(),
          scroll:[port.scrollTop,port.scrollHeight], connected:!!slot.detach, hidden:document.hidden,
          modal:!!document.querySelector('dialog[open], :popover-open'), source:slot.hidden };
      })()`));
      throw error;
    });
    for (let i = 0; i < 200 && !guest.isDestroyed() && !win.contentView.children.some(v => v.children.some(c => c.webContents === guest)); i++) await delay(15);
    const clip = win.contentView.children.find(v => v.children.some(c => c.webContents === guest));
    assert(clip && clip.getVisible() && clip.getBounds().height > 0, '画布未进入气泡');
    console.log('PASS streaming HTML guest attached');
    assert.notEqual(guest.session, win.webContents.session);
    assert.equal(guest.session.isPersistent(), false);
    assert.equal(await guest.executeJavaScript('window.blocked && !window.fold && !window.require && !window.opener && window.parent === window'), true);
    assert.equal(await guest.executeJavaScript('window.blocked'), true);
    assert.deepEqual(await guest.executeJavaScript(`(async () => {
      const ctx = document.querySelector('canvas').getContext('2d');
      const pixel = () => new Promise(resolve => requestAnimationFrame(() => resolve(ctx.getImageData(0,0,1,1).data[0])));
      const range = document.querySelector('input');
      range.value = '37'; range.dispatchEvent(new Event('input'));
      return [document.querySelector('output').value, (await pixel()) !== (await pixel())];
    })()`), ['37', true]);
    console.log('PASS streaming HTML interaction');
    assert.equal(await guest.executeJavaScript(`!window.foldPreview && !window.nextHeight && !window.ResizeObserver`), true);
    const view = clip.children.find(c => c.webContents === guest);
    const readHeight = () => js(`document.querySelector('#previewFixture fold-html').getBoundingClientRect().height`);
    async function expectHeight(expected) {
      const zoom = win.webContents.getZoomFactor();
      for (let i = 0; i < 100; i++) {
        const actual = await readHeight();
        if (guest.isDestroyed()) assert.fail('气泡视图提前销毁 ' + JSON.stringify(await js(`(() => {
          const slot = document.querySelector('#previewFixture fold-html');
          return { slot: slot.getBoundingClientRect().toJSON(), port: slot.closest('.chat-messages-container').getBoundingClientRect().toJSON(), scale: devicePixelRatio };
        })()`)));
        if (Math.abs(actual - expected) <= expected * 2 ** -23 && Math.abs(guest.getZoomFactor() - zoom) < 0.001 &&
            Math.abs(view.getBounds().height - expected * zoom) < 1) {
          // Let the guest process the native resize before changing its content.
          await guest.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
          return;
        }
        await delay(20);
      }
      assert.fail(`气泡高度 ${await readHeight()} CSS px，子视图 ${view.getBounds().height} DIP，预期 ${expected} × ${zoom}`);
    }
    await expectHeight(123);
    await guest.executeJavaScript(`document.body.style.minHeight = '1800px'`);
    await expectHeight(1800);
    assert(clip.getBounds().height < view.getBounds().height, '长报告只裁剪可视区域，不截短气泡');
    await guest.executeJavaScript(`document.body.style.removeProperty('min-height')`);
    await expectHeight(123);
    const originalZoom = win.webContents.getZoomFactor();
    try {
      win.webContents.setZoomFactor(1.25);
      await expectHeight(123);
    } finally {
      win.webContents.setZoomFactor(originalZoom);
    }
    await expectHeight(123);
    console.log('PASS inline HTML natural height / reflow / zoom');
    assert.equal(await js(`document.getElementById('previewFixture').finishStream()`), true,
      '后续文本和终稿不应重建同一交互块');
    assert.equal(await guest.executeJavaScript(`document.querySelector('input').value`), '37');
    assert.deepEqual(prompts, [true, true, true], '气泡预览不再弹窗');
    console.log('PASS streaming HTML final state');

    // Non-overlapping model picker popover must keep inline HTML visible and alive;
    // modal settings sheet must temporarily hide clip without destroying guest state, then restore on close.
    await js(`document.querySelector('#previewFixture fold-html').scrollIntoView({ block: 'start', behavior: 'instant' });
      document.getElementById('modelPicker').showPopover()`);
    await delay(60);
    assert.equal(guest.isDestroyed(), false, '打开模型选择器不得销毁内联 HTML 沙箱');
    assert.equal(clip.getVisible(), true, '不重叠的模型选择器不得隐藏内联 HTML 渲染');
    await js(`document.getElementById('modelPicker').hidePopover()`);
    for (let i = 0; i < 40 && await js(`document.getElementById('modelPicker').matches(':popover-open') || document.getElementById('modelPicker').getAnimations().length > 0`); i++) await delay(20);
    assert.equal(clip.getVisible(), true);

    const prevSize = win.getContentSize();
    win.setContentSize(1800, 920);
    await guest.executeJavaScript(`document.body.style.background = 'rgb(0, 200, 70)';
      new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`);
    await delay(40);
    await js(`document.getElementById('nextUiAccountSettingsBtn').click()`);
    for (let i = 0; i < 60 && (clip.getVisible() || await js(`document.getElementById('preferences').getAnimations().length > 0`)); i++) await delay(20);
    assert.equal(await js(`document.getElementById('preferences').open`), true);
    assert.equal(clip.getVisible(), false, '模态设置打开期间应临时隐藏原生预览层防穿透');
    assert.equal(guest.isDestroyed(), false, '打开设置不得销毁内联 HTML 沙箱');
    const probePoint = await js(`(() => {
      const slot = document.querySelector('#previewFixture fold-html').getBoundingClientRect();
      const sheet = document.getElementById('preferences').getBoundingClientRect();
      return { x: Math.round(slot.left + 16), y: Math.round(slot.top + Math.min(40, slot.height / 2)), sheetLeft: Math.round(sheet.left) };
    })()`);
    assert(probePoint.x + 8 < probePoint.sheetLeft, `测试探针需位于设置面板左侧未遮挡区: ${JSON.stringify(probePoint)}`);
    const backdropShot = await win.webContents.capturePage({ x: probePoint.x, y: probePoint.y, width: 2, height: 2 });
    const bmp = backdropShot.toBitmap();
    assert(bmp.length >= 4 && bmp[1] > bmp[0] + 35 && bmp[1] > bmp[2] + 35,
      `设置打开时毛玻璃后方应保留沙箱快照底衬而非空白缺口: [${bmp[0]}, ${bmp[1]}, ${bmp[2]}]`);
    await js(`document.getElementById('closePreferences').click()`);
    for (let i = 0; i < 60 && (!clip.getVisible() || await js(`document.getElementById('preferences').open || document.getElementById('preferences').getAnimations().length > 0`)); i++) await delay(20);
    await guest.executeJavaScript(`document.body.style.removeProperty('background')`);
    win.setContentSize(prevSize[0], prevSize[1]);
    assert.equal(clip.getVisible(), true, '关闭设置后内联 HTML 预览必须自动恢复可见');
    assert.equal(guest.isDestroyed(), false);
    assert.equal(await guest.executeJavaScript(`document.querySelector('input').value`), '37', '关闭设置后内联 HTML 交互状态应无损保留');
    console.log('PASS inline HTML survives model picker popover & preferences modal without teardown');
    // innerHeight rounds the viewport, but CSS vh may include fractional pixels.
    const vh = await guest.executeJavaScript(`document.body.style.minHeight = 'calc(100vh + 40px)';
      const flow = document.documentElement.getBoundingClientRect().height;
      Math.ceil(flow - flow * 2 ** -23)`);
    await expectHeight(vh);
    await delay(250);
    assert(Math.abs(await readHeight() - vh) <= vh * 2 ** -23, '不能将气泡自身引发的 vh 变化继续回写');
    const gone = once(guest, 'destroyed');
    await js(`document.querySelector('#previewFixture .html-source').click()`);
    await gone;
    assert(!win.contentView.children.includes(clip));
    const reopened = once(app, 'web-contents-created', { signal: AbortSignal.timeout(5000) });
    await js(`document.querySelector('#previewFixture .html-source').click();
      document.querySelector('#previewFixture fold-html').scrollIntoView({block:'center', behavior:'instant'})`);
    const [, again] = await reopened;
    await once(again, 'did-finish-load', { signal: AbortSignal.timeout(5000) });
    const exited = once(again, 'destroyed', { signal: AbortSignal.timeout(5000) });
    const scroll = await js(`(() => {
      const root = document.querySelector('#previewFixture');
      const port = root.closest('.chat-messages-container');
      // Add actual trailing content, independent of theme padding and window size.
      const tail = document.createElement('div');
      tail.style.flex = '0 0 ' + (2 * port.clientHeight) + 'px';
      root.append(tail);
      port.scrollTo({ top: port.scrollHeight, behavior: 'instant' });
      return { bottom: root.querySelector('fold-html').getBoundingClientRect().bottom,
        top: port.getBoundingClientRect().top, offset: port.scrollTop, height: port.clientHeight, total: port.scrollHeight };
    })()`);
    assert(scroll.offset > 0 && scroll.bottom < scroll.top, `必须真实滚出视口: ${JSON.stringify(scroll)}`);
    await exited;
    await untouched();
    console.log('PASS inline HTML / autoplay / isolated / animation / slider / source teardown');
  } finally {
    approval.resolve({ response:0 });
    app.removeListener('browser-window-created', created);
    dialog.showMessageBox = original;
    for (const child of children) if (!child.isDestroyed()) child.destroy();
    await new Promise(resolve => server.close(resolve));
    await js(`document.querySelector('#previewFixture')?.dispose(); document.getElementById('chatMessages').style.removeProperty('display')`);
  }
}

app.on('window-all-closed', () => {});
setTimeout(() => app.exit(1), 30000);
app.whenReady().then(async () => {
  const display = runSmoke.testDisplay();
  const root = await mkdtemp(join(tmpdir(), 'fold-preview-'));
  const original = dialog.showOpenDialog;
  let win;
  try {
    const files = ['a.png','b.png'].map(name => join(root,name));
    for (const file of files) await writeFile(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[files.shift()] });
    // Previews need a registered scope and an empty message history.
    const { openRegistry } = await import('../runtime/registry.mjs');
    const registry = await openRegistry(root);
    const agent = await registry.createAgent('U05');
    await registry.createTopic(agent.id, 'U05');
    win = await openWindow(root, undefined, root, display);
    const js = code => win.webContents.executeJavaScript(code);
    for (let i=0;i<100 && !await js(`!!document.querySelector('#topicList button[aria-current]')`);i++) await delay(30);
    assert.ok(await js(`!!document.querySelector('#topicList button[aria-current]')`));
    const order = () => js(`Array.from(document.querySelectorAll('#attachmentPreviewArea figcaption'), i => i.title).join(',')`);
    for (const expected of ['a.png','a.png,b.png']) {
      await js(`document.querySelector('#pickImage').click()`);
      for (let n=0; n<100 && await js(`document.querySelector('#pickImage').disabled`); n++) await delay(30);
      assert.equal(await order(), expected, await js(`document.querySelector('#previewStatus').textContent`));
    }
    await js(`document.querySelector('#attachmentPreviewArea button:nth-of-type(2)').click()`);
    assert.equal(await order(),'b.png,a.png');
    await js(`document.querySelector('#attachmentPreviewArea button:nth-of-type(3)').click()`);
    for (let n=0; n<100 && await order() !== 'a.png'; n++) await delay(30);
    assert.equal(await order(),'a.png');
    console.log('PASS local PNG decode, reorder and removal');
    // Hold a pasted file across a topic switch, then delay the original draft's
    // thumbnail restore across another switch to an empty page.
    assert(await js(`(async () => {
      const original = window.createImageBitmap;
      const start = Promise.withResolvers(), release = Promise.withResolvers();
      const frames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      try {
        window.createImageBitmap = async (...args) => { start.resolve(); await release.promise; return original(...args); };
        const blob = await new Promise(resolve => attachmentPreviewArea.querySelector('canvas').toBlob(resolve));
        const transfer = new DataTransfer();
        transfer.items.add(new File([blob], 'late.png', { type: 'image/png' }));
        messageInput.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer }));
        await start.promise;
        createTopic.click();
        release.resolve();
        await frames();
        if (attachmentPreviewArea.childElementCount || !sendMessageBtn.disabled) return false;
        const restoring = Promise.withResolvers(), resume = Promise.withResolvers();
        window.createImageBitmap = async (...args) => { restoring.resolve(); await resume.promise; return original(...args); };
        topicList.querySelector('button').click();
        await restoring.promise;
        createTopic.click();
        resume.resolve();
        await frames();
        return !attachmentPreviewArea.childElementCount && sendMessageBtn.disabled;
      } finally { window.createImageBitmap = original; release.resolve(); }
    })()`), '迟到的图片不能落到新话题');
    await js(`topicList.querySelector('button').click()`);
    for (let i=0;i<100 && await order() !== 'a.png';i++) await delay(25);
    assert.equal(await order(), 'a.png');
    console.log('PASS late paste and thumbnail restoration cannot cross topics');
    const second = await mkdtemp(join(root,'next-'));
    await writeFile(join(root,'first.md'),'<b>local</b>');
    await writeFile(join(second,'second.txt'),'second');
    const picks = [root,null,second];
    dialog.showOpenDialog = async () => {
      const path = picks.shift();
      return { canceled:!path, filePaths:path ? [path] : [] };
    };
    async function click(selector, condition) {
      await js(`document.querySelector('${selector}').click()`);
      for (let i=0;i<100;i++) {
        if (await js(condition)) return;
        await delay(25);
      }
      assert.fail(condition + ': ' + await js(`document.querySelector('#vcpSidePane').innerText`));
    }
    const pick = () => click('#workspacePickerBtn',`!document.querySelector('#workspacePickerBtn').disabled`);
    const text = `document.querySelector('#vcpSidePane pre').textContent`;
    await pick();
    await click('#workspaceFiles button',`${text} === '<b>local</b>'`);
    await pick();
    assert.equal(await js(text),'<b>local</b>');
    assert.equal(await order(),'a.png');
    await js(`(() => { const input=document.querySelector('#messageInput');
      input.value='U05-only'; input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await click('#sendMessageBtn', `document.querySelector('#status').textContent === '就绪'`);
    for (let i=0;i<100 && !requests.length;i++) await delay(30);
    assert.equal(requests.length,1);
    const { messages } = requests[0];
    assert.deepEqual(messages, [
      { role: 'system', content: 'Threadfold offline demo', timestamp: 0 },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'U05-only' },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
        ],
        timestamp: 1,
      },
    ]);
    assert.doesNotMatch(JSON.stringify(requests), /fold-preview-|first\.md|<b>local|next-/i);
    assert.equal(await order(), '');
    assert.equal(await js(`document.querySelectorAll('#chatMessages .message-image-thumb img').length`), 1);
    assert.equal(await js(`Boolean(document.querySelector('#lightboxStage img'))`), false);
    await click('.message-image-thumb', `Boolean(document.querySelector('#imageLightbox[open] #lightboxStage img')?.src)`);
    assert.equal(await js(`document.querySelector('#lightboxCaption').textContent`), 'a.png');
    await js(`document.querySelector('#closeLightbox').click()`);
    for (let i = 0; i < 40 && await js(`Boolean(document.querySelector('#imageLightbox[open], #lightboxStage img'))`); i++) await delay(20);
    assert.equal(await js(`Boolean(document.querySelector('#imageLightbox[open], #lightboxStage img'))`), false);
    console.log('PASS U05: multimodal image attaches & previews via dynamic lightbox while read-only workspace stays local');
    await pick();
    assert.equal(await js(text),'');
    assert.equal(await js(`document.querySelector('.side-pane-tabs').childElementCount`),0);
    await click('#workspaceFiles button',`${text} === 'second'`);
    await click('#hideInspector',`document.querySelector('#vcpSidePane').hidden`);
    await click('#toggleInspector',`!document.querySelector('#vcpSidePane').hidden`);
    assert.equal(await js(text), 'second', '收起不可清空或撤权');
    assert.equal(await order(), '');
    await click('#closeSidePaneBtn',`document.querySelector('#vcpSidePane').hidden`);
    assert.equal(await js(text),'');
    console.log('PASS workspace text, cancel, switch and revoke UI');

    const raw = '**甲** `x` $x$ <b>乙</b> 🙂\n<script>window.bad=1</script> ![x](https://example.invalid/x) <<<[TOOL_REQUEST]>>>';
    async function send(value, count) {
      await js(`(() => { const input=document.querySelector('#messageInput');
        input.value=${JSON.stringify(value)}; input.dispatchEvent(new Event('input',{bubbles:true}));
        document.querySelector('#sendMessageBtn').click(); })()`);
      for (let i=0;i<500;i++) {
        if (requests.length === count && await js(`document.querySelector('#status').textContent === '就绪'`)) return;
        await delay(30);
      }
      assert.fail('send did not settle: ' + count);
    }
    await send(raw, 2);
    assert.equal(await js('window.bad'), undefined);
    const closed = once(win,'closed'); win.close(); await closed;
    win = await openWindow(root, undefined, root, display);
    for (let i=0;i<100 && !await js(`document.querySelector('#status').textContent === '就绪'`);i++) await delay(30);
    await send('next', 3);
    assert.equal(await js('window.bad'), undefined);
    assert.equal(requests[2].messages[1].content[1].type, 'image');
    assert.deepEqual(requests[2].messages.slice(-3).map(m => [m.role,m.content]), [
      ['user',raw], ['assistant', [{ type: 'text', text: '离线回声 · ' + raw }]], ['user','next'],
    ]);
    console.log('PASS U04: original rich text survives restart into Pi request');
    await checkHtmlPreview(win, js, display);
  } finally {
    dialog.showOpenDialog = original;
    if (win) { const done = once(win,'closed'); win.close(); await done; }
    await rm(root,{recursive:true,force:true});
  }
}).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
