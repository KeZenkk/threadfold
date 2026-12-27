'use strict';
const { join } = require('node:path');
const { once } = require('node:events');
const runSmoke = require('./run-smoke.cjs');
const prompt = '请用中文做一份简短的月下潮汐观测视觉报告，各段空一行：先输出一段无围栏的 <div style="background:#102036;color:white;padding:18px">，内含 display:grid 的三栏潮汐状态卡，闭合 div。再写 Markdown 表格和 LaTeX 公式。然后用 svg 代码块逐条写出渐变海浪路径、中文双站连线、旋转风车，旋转用 <animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="1.1s" repeatCount="indefinite"/> 置于 g 内，不用其他动画。最后一个 html 代码块实现离线 Canvas 海浪和调速滑块，不加载外部资源。整体代码紧凑，无需解释。';

if (!process.versions.electron) {
  const [action, service, model, ...rest] = process.argv.slice(2);
  if (action !== '--send' || !service || !model || rest.length) {
    throw new Error('Usage: node scripts/live-model.cjs --send SERVICE_URL MODEL_ID');
  }
  return runSmoke(__filename, { prefix: 'fold-live-', timeout: 0,
    args: [action, `--service=${service}`, `--model=${model}`],
    prepare(profile) {
      if (process.platform !== 'win32') return;
      // Electron on Windows binds safeStorage to DPAPI-protected Local State.
      // Seed only that opaque binding before Chromium starts. Never copy the
      // service key files, cookies, chat history or the live browser profile.
      const { readFileSync, writeFileSync } = require('node:fs');
      const state = join(process.env.APPDATA, 'threadfold', 'Local State');
      const encrypted = JSON.parse(readFileSync(state, 'utf8')).os_crypt?.encrypted_key;
      if (typeof encrypted !== 'string' || !encrypted) throw new Error('系统加密配置不可用，未发送。');
      writeFileSync(join(profile, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: encrypted } }),
        { flag: 'wx', mode: 0o600 });
    } });
}
const { app, safeStorage } = require('electron');
const scratch = app.getPath('userData');
const modelRoot = app.commandLine.getSwitchValue('fixture') ||
  (app.commandLine.hasSwitch('send') && join(app.getPath('appData'), 'threadfold'));
if (!modelRoot) {
  console.error('自动回归缺少隔离模型目录，未发送。');
  return app.exit(1);
}
// Test fixtures own their profile. Never open the production session on Windows.
if (process.platform !== 'win32' || app.commandLine.hasSwitch('fixture')) {
  app.setPath('userData', modelRoot);
  app.setPath('sessionData', modelRoot);
}
if (!app.requestSingleInstanceLock()) {
  console.error('正式窗口正在使用本机配置，未发送。');
  return app.exit(1);
}
const { openWindow } = require('../desktop/main.cjs');

// Runs in the synthetic chat window. Return counters only, never message text.
async function measure(question) {
  const status = document.getElementById('status');
  const messageInput = document.getElementById('messageInput');
  const sendMessageBtn = document.getElementById('sendMessageBtn');
  const chatMessages = document.getElementById('chatMessages');
  messageInput.value = question;
  messageInput.dispatchEvent(new Event('input'));
  if (sendMessageBtn.disabled || chatMessages.childElementCount) throw new Error('not ready');
  const start = performance.now();
  let first, previous, updates = 0, svgDuringStream = false;
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => {
      const row = chatMessages.querySelector('.assistant');
      const body = row?.querySelector('.md-content:not([hidden])');
      const text = body && !body.querySelector('.reply-wait') ? body.textContent : '';
      if (text && previous !== text) {
        first ??= performance.now();
        previous = text;
        updates++;
      }
      if (row?.dataset.state === 'running' && row.querySelector('canvas')) svgDuringStream = true;
      if (!chatMessages.childElementCount || ['running','saving'].includes(status.dataset.phase)) return;
      observer.disconnect();
      if (row?.dataset.state !== 'completed') return reject(new Error('incomplete'));
      resolve({ firstTextMs: first == null ? null : Math.round(first - start), completedMs: Math.round(performance.now() - start),
        updates, svgDuringStream, canvas: !!row.querySelector('canvas'), table: !!row.querySelector('table'),
        card: !!row.querySelector('.visual-card'), animated: !!row.querySelector('.svg-block img'),
        math: !!row.querySelector('.katex'), html: !!row.querySelector('.html-preview'),
        usage: document.getElementById('usageText').textContent.match(/\d+|—/g) });
    });
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-phase','data-state'], childList: true, characterData: true });
    sendMessageBtn.click();
  });
}

let stage = '读取配置';
app.whenReady().then(async () => {
  const service = app.commandLine.getSwitchValue('service');
  const model = app.commandLine.getSwitchValue('model');
  const root = join(scratch, 'synthetic');
  const { openProfileStore } = await import('../runtime/profile-store.mjs');
  const { modelKeys } = await import('../desktop/model-keys.mjs');
  const { modelConfigs } = await import('../desktop/model-catalog.mjs');
  const store = await openProfileStore(modelRoot);
  const provider = (await store.list()).find(p => p.baseUrl === service);
  const config = provider && modelConfigs(provider, await store.load()).get(model);
  if (!config || !(await modelKeys(modelRoot, safeStorage).list([config])).length) {
    console.error('没有该地址和模型的已存配置或密钥，未发送。');
    return app.exit(1);
  }
  const { openRegistry } = await import('../runtime/registry.mjs');
  const registry = await openRegistry(root);
  const agent = await registry.createAgent('隔离实测');
  await registry.createTopic(agent.id, '月下潮汐');
  stage = '准备实测窗口';
  const win = await openWindow(root, undefined, modelRoot, runSmoke.testDisplay());
  const wc = win.webContents;
  const wait = (contents, condition) => contents.executeJavaScript(`(async () => {
    const start = performance.now();
    while (!(${condition})) {
      if (performance.now() - start > 10000) throw new Error('UI not ready');
      await new Promise(requestAnimationFrame);
    }
  })()`);
  await wait(wc, `document.getElementById('status').dataset.phase === 'idle' && !runMode.disabled`);
  stage = '打开设置';
  const created = once(app, 'web-contents-created');
  await wc.executeJavaScript('nextUiAccountSettingsBtn.click(); modelTab.click()');
  const [, form] = await created;
  await wait(form, `document.getElementById('apply')?.disabled === false`);
  stage = '使用已存密钥';
  if (app.commandLine.hasSwitch('fixture')) {
    const selected = await form.executeJavaScript(`(() => {
      const row = [...modelRows.children].find(item => item.querySelector('.model-id').value === ${JSON.stringify(model)});
      row.querySelector('input[type=radio]').click();
      return [contextWindow.valueAsNumber, temperature.valueAsNumber];
    })()`);
    require('node:assert/strict').deepEqual(selected, [config.contextWindow, config.temperature]);
  }
  const result = await form.executeJavaScript(`modelSetup.apply(${JSON.stringify({ config, key: null,
    system: '', remember: false, rememberKey: false, suggestTitle: false })})`);
  if (!result.ok) throw new Error('grant failed');
  stage = '切换目标模型';
  await wc.executeJavaScript('preferences.close()');
  await wait(wc, `!preferences.open && Array.from(modelPicker.querySelectorAll('[data-provider] .model-option[aria-pressed="true"]')).some(button =>
    button.closest('section').dataset.provider === ${JSON.stringify(service)} && button.textContent === ${JSON.stringify(model)})`);
  stage = '发送合成题与等待终稿';
  // This unattended probe measures generation only, not execution of model HTML.
  await wc.insertCSS('fold-html { display: none !important; }');
  const metrics = await wc.executeJavaScript(`(${measure.toString()})(${JSON.stringify(prompt)})`);
  await wait(wc, `document.getElementById('status').dataset.phase === 'idle'`);
  if (!app.commandLine.hasSwitch('fixture')) {
    console.log('Generation finished', metrics);
    stage = '历史复核';
    const check = `(() => {
      const row = document.querySelector('#chatMessages .assistant');
      return [row?.dataset.state, ...['.visual-card','.svg-block img','.html-preview','table','.katex'].map(s => !!row?.querySelector(s))];
    })()`;
    const before = await wc.executeJavaScript(check);
    // Re-mount the topic without reloading the page or clearing the guest guard.
    await wc.executeJavaScript(`document.getElementById('createTopic').click()`);
    await wait(wc, `!chatMessages.querySelector('.assistant')`);
    await wc.executeJavaScript(`Array.from(topicList.querySelectorAll('button')).find(b => b.textContent.includes('月下潮汐')).click()`);
    await wait(wc, `chatMessages.querySelector('.assistant')?.dataset.state === 'completed'`);
    metrics.reopened = JSON.stringify(before) === JSON.stringify(await wc.executeJavaScript(check));
    if (metrics.animated) await wc.executeJavaScript(`document.querySelector('.svg-block img').decode()`);
  }
  console.log('LIVE MODEL', metrics);
  win.close();
}).catch(error => {
  console.error(`实测未完成：${stage}。未自动重试。`);
  if (error.message === 'incomplete') console.error('未获得完整终稿。');
  app.exit(1);
});
