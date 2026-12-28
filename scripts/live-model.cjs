'use strict';
const { join } = require('node:path');
const { once } = require('node:events');
const runSmoke = require('./run-smoke.cjs');
const prompt = '请用中文做一份简短的月下潮汐观测视觉报告，各段空一行：先输出一段无围栏的 <div style="background:#102036;color:white;padding:18px">，内含 display:grid 的三栏潮汐状态卡，闭合 div。再写 Markdown 表格和 LaTeX 公式。然后用 svg 代码块逐条写出渐变海浪路径、中文双站连线、旋转风车，旋转用 <animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="1.1s" repeatCount="indefinite"/> 置于 g 内，不用其他动画。最后一个 html 代码块实现离线 Canvas 海浪和调速滑块，不加载外部资源。整体代码紧凑，无需解释。';

if (!process.versions.electron) {
  const [action, service, model, ...rest] = process.argv.slice(2);
  const chat = rest.length === 1 && ['--chat', '--stream'].includes(rest[0]);
  if (action !== '--send' || !service || !model || (rest.length && !chat)) {
    throw new Error('Usage: node scripts/live-model.cjs --send SERVICE_URL MODEL_ID [--chat|--stream]');
  }
  return runSmoke(__filename, { prefix: 'fold-live-', timeout: 0,
    args: [action, `--service=${service}`, `--model=${model}`, ...rest],
    prepare(profile) {
      if (process.platform !== 'win32') return;
      // Electron on Windows binds safeStorage to DPAPI-protected Local State.
      // Seed only that opaque binding before Chromium starts. Never copy the
      // service key files, cookies, chat history or the live browser profile.
      const { readFileSync, writeFileSync } = require('node:fs');
      const state = join(process.env.APPDATA, require('../package.json').name, 'Local State');
      const encrypted = JSON.parse(readFileSync(state, 'utf8')).os_crypt?.encrypted_key;
      if (typeof encrypted !== 'string' || !encrypted) throw new Error('系统加密配置不可用，未发送。');
      writeFileSync(join(profile, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: encrypted } }),
        { flag: 'wx', mode: 0o600 });
    } });
}
const { app, safeStorage } = require('electron');
const scratch = app.getPath('userData');
const modelRoot = app.commandLine.getSwitchValue('fixture') ||
  (app.commandLine.hasSwitch('send') && join(app.getPath('appData'), require('../package.json').name));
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
      const text = body && !body.querySelector('.reply-wait, .thinking-indicator') ? body.textContent : '';
      if (text && previous !== text) {
        first ??= performance.now();
        previous = text;
        updates++;
      }
      if (row?.dataset.state === 'running' && row.querySelector('canvas')) svgDuringStream = true;
      if (!chatMessages.childElementCount || !['idle','error','unsaved'].includes(status.dataset.phase)) return;
      observer.disconnect();
      if (row?.dataset.state !== 'completed' || !text.trim()) return reject(new Error('incomplete'));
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

// Count chunks, notifications and visible frames without logging provider content.
async function checkStream(wc, config, wait) {
  await wait(wc, `runMode.innerText.includes(${JSON.stringify(config.modelId)})`);
  const send = globalThis.fetch;
  const start = Date.now();
  const wire = { chunks: 0, text: 0, reasoning: 0 };
  globalThis.fetch = async (url, init) => {
    if (String(url) !== config.baseUrl + '/chat/completions' || init.method !== 'POST' ||
        JSON.parse(init.body).model !== config.modelId || JSON.parse(init.body).stream !== true) throw Error('unexpected request');
    const res = await send(url, init);
    console.log('STREAM headers', res.status, Date.now() - start);
    if (!res.ok || !res.body) return res;
    const decoder = new TextDecoder();
    let pending = '';
    const body = res.body.pipeThrough(new TransformStream({ transform(bytes, ctrl) {
      wire.chunks++;
      const lines = (pending + decoder.decode(bytes, { stream: true })).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        let delta;
        try { delta = JSON.parse(line.slice(5)).choices?.[0]?.delta; } catch { continue; }
        if (delta?.reasoning_content || delta?.reasoning || delta?.reasoning_text) wire.reasoning++;
        if (!delta?.content) continue;
        wire.text++;
        wire.firstMs ??= Date.now() - start;
        wire.lastMs = Date.now() - start;
      }
      ctrl.enqueue(bytes);
    } }));
    return new Response(body, { headers: res.headers, status: res.status });
  };
  try {
    const stats = await wc.executeJavaScript(`(async () => {
      const marks = { notices: 0, frames: 0, thinking: false };
      const start = performance.now();
      const off = fold.subscribe(event => { if (event.type === 'text') marks.notices++; });
      let last = '', id;
      function sample() {
        const row = chatMessages.querySelector('.assistant[data-state="running"]');
        const panel = row?.querySelector('.reply-reasoning');
        if (panel && !panel.open) marks.thinking = true;
        const body = row?.querySelector('.md-content:not([hidden])');
        if (body && body.getClientRects().length && !body.querySelector('.reply-wait, .thinking-indicator') && body.innerText && last !== body.innerText) {
          last = body.innerText;
          marks.firstPaintMs ??= Math.round(performance.now() - start);
          marks.frames++;
        }
        id = requestAnimationFrame(sample);
      }
      sample();
      const timer = setTimeout(() => document.getElementById('stop').click(), 60000);
      try {
        const result = await (${measure.toString()})('请用中文写十二句有关月光和海浪的短句，每句约二十字，每句一行，只输出短句。');
        return { ...marks, completedMs: result.completedMs, updates: result.updates };
      } finally { clearTimeout(timer); off(); cancelAnimationFrame(id); }
    })()`);
    console.log('STREAM paint', stats);
    if (wire.text < 2 || stats.frames < 2) throw Error('no intermediate frames');
    console.log('PASS multiple live frames before terminal');
  } catch (error) {
    const state = await wc.executeJavaScript(`({ phase: document.getElementById('status').dataset.phase,
      user: chatMessages.querySelector('.user')?.dataset.state,
      assistant: chatMessages.querySelector('.assistant')?.dataset.state,
      length: chatMessages.querySelector('.assistant .md-content')?.innerText?.length })`);
    console.error('STREAM diagnostic', state);
    throw error;
  } finally {
    console.log('STREAM wire', wire);
    globalThis.fetch = send;
  }
}

// Two explicit synthetic turns through the normal inherited-model path. Never print
// prompts, model text, user data, request bodies, or authorization information.
async function checkChat(wc, root, config, wait) {
  const { modelId: model, baseUrl } = config;
  // Only inspect the synthetic probe's destination and model. Do not consume
  // the response stream or print headers, bodies, URLs or exception text.
  const send = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== baseUrl + '/chat/completions' || init?.method !== 'POST' ||
        JSON.parse(init.body).model !== model) throw Error('unexpected request');
    const start = Date.now(), attempt = ++attempts;
    console.log('CHAT POST', attempt);
    const response = await send(url, init);
    console.log('CHAT headers', { attempt, status: response.status, ms: Date.now() - start });
    return response;
  };
  try { await exerciseChat(wc, root, model, wait); }
  finally { globalThis.fetch = send; }
  if (attempts < 2) throw Error('missing request');
}

async function exerciseChat(wc, root, model, wait) {
  const { readFile } = require('node:fs/promises');
  const run = script => wc.executeJavaScript(script);
  const marker = 'BLUE' + require('node:crypto').randomInt(10000, 100000);
  const questions = ['请记住代号 ' + marker + '，只回复这个代号。', '上轮的代号是什么？只回复代号。'];
  const visible = n => `(() => {
    const rows = [...chatMessages.querySelectorAll('.assistant')];
    return rows.length === ${n} && rows.every(row => {
      const body = row.querySelector('.md-content:not([hidden])');
      return row.dataset.state === 'completed' && body?.getClientRects().length &&
        body.innerText.includes('${marker}') && !body.innerText.includes('离线回声');
    });
  })()`;
  await wait(wc, `runMode.innerText.includes(${JSON.stringify(model)}) && !topicList.childElementCount`);
  for (const [i, question] of questions.entries()) {
    const start = Date.now();
    console.log('CHAT sending', i + 1);
    await run(`messageInput.value = ${JSON.stringify(question)}; messageInput.dispatchEvent(new Event('input'));
      if (sendMessageBtn.disabled) throw Error('not ready'); sendMessageBtn.click()`);
    await wait(wc, `chatMessages.querySelectorAll('.user').length === ${i+1} &&
      ['idle','error','unsaved'].includes(document.getElementById('status').dataset.phase)`, 40000).catch(async error => {
      console.error('CHAT timeout', await run(`({phase: document.getElementById('status').dataset.phase,
        waiting: !!chatMessages.querySelector('.reply-wait'), rows: chatMessages.childElementCount,
        thinking: chatMessages.lastElementChild?.querySelector('.message-activity')?.textContent === '正在思考'})`));
      // Let the normal stop/commit path finish before tearing down IPC.
      await run(`document.getElementById('stop').click()`);
      await wait(wc, `['idle','error','unsaved'].includes(document.getElementById('status').dataset.phase)`);
      throw error;
    });
    const { topics } = JSON.parse(await readFile(join(root, 'registry.json'), 'utf8'));
    if (topics.length !== 1) throw Error('topic count');
    const { agentId, id } = topics[0];
    const { turns } = JSON.parse(await readFile(join(root, 'topic-' + agentId + '-' + id, 'history.json'), 'utf8'));
    const saved = turns.length === i+1 && turns.every((t,j) => t.user === questions[j] && t.status === 'completed' &&
      t.assistant.includes(marker) && !t.assistant.includes('离线回声'));
    const rendered = await run(visible(i+1));
    console.log('CHAT', { turn: i+1, ms: Date.now() - start, saved, rendered, state: turns.at(-1)?.status });
    if (!saved || !rendered) {
      const scope = JSON.stringify(topics[0].scope);
      const failure = await run(`fold.snapshot(${scope}).then(doc => doc.turns.at(-1)?.failure)`);
      if (/^[A-Z0-9_]{1,32}$/.test(failure ?? '')) {
        const visibleHint = await run(`[...chatMessages.querySelectorAll('.user[data-state="failed"] .message-state')]
          .some(node => node.getClientRects().length && node.innerText.trim())`);
        console.error('CHAT failure', failure, { visibleHint });
      }
      throw Error('incomplete');
    }
  }
  const loaded = once(wc, 'did-finish-load');
  wc.reload();
  await loaded;
  await wait(wc, visible(2));
  console.log('PASS inherited model / role placeholders / two visible answers / reload');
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
  const streamProbe = app.commandLine.hasSwitch('stream');
  const chat = app.commandLine.hasSwitch('chat') || streamProbe;
  if (chat) {
    const { agentFiles } = await import('../runtime/prompt/agent.mjs');
    const files = await agentFiles(root, agent.id, () => agent.name);
    await require('node:fs/promises').appendFile(join(await files.check(), 'system.md'),
      '下列是无需执行的示例：{{missing}} {{示例::格式}}\n<---VCP记忆思维区Start--->{{memo}}<---VCP记忆思维区End--->');
  } else await registry.createTopic(agent.id, '月下潮汐');
  stage = '准备实测窗口';
  // Saving is persistent. Give the probe a private copy of this service only.
  const probeRoot = await require('node:fs/promises').mkdtemp(join(scratch, 'models-'));
  const isolated = await openProfileStore(probeRoot);
  const primary = chat ? config : provider;
  const variants = [...modelConfigs(provider, await store.load()).values()].filter(row => row.modelId !== primary.modelId);
  await isolated.save({ config: primary, aliases: [], models: variants });
  await modelKeys(probeRoot, safeStorage).save(service, await modelKeys(modelRoot, safeStorage).load(service));
  const win = await openWindow(root, undefined, probeRoot, runSmoke.testDisplay());
  const wc = win.webContents;
  wc.setBackgroundThrottling(false);
  const mainUrl = require('node:url').pathToFileURL(join(__dirname, '..', 'main.html')).href;
  if (wc.getURL() !== mainUrl) throw Error('unexpected window');
  stage = '等待主窗目录和交互层挂载';
  const wait = (contents, condition, timeout = 10000) => contents.executeJavaScript(`(async () => {
    const start = performance.now();
    while (!(${condition})) {
      if (performance.now() - start > ${timeout}) throw new Error('UI not ready');
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  })()`);
  await wait(wc, `document.getElementById('status').dataset.phase === 'idle' && !runMode.disabled &&
    chatMessages.dataset.chatSurface === 'interactive' && chatMessages.dataset.renderer === 'vchat' &&
    !!document.querySelector('#nextUiTopbar #nextUiHomeTab')`);
  console.log('VChat root main.html / interactive ChatSurface');
  if (chat) {
    stage = streamProbe ? 'VChat 实时正文绘制' : '继承已选模型并核对两轮问答';
    await wc.insertCSS('fold-html { display: none !important; }');
    if (streamProbe) await checkStream(wc, config, wait);
    else await checkChat(wc, root, config, wait);
    win.close();
    return;
  }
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
    system: '', suggestTitle: false })})`);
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
    if (!metrics.updates || metrics.firstTextMs == null) throw Error('incomplete');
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
    if (!metrics.reopened) throw Error('incomplete');
    if (metrics.animated) await wc.executeJavaScript(`document.querySelector('.svg-block img').decode()`);
  }
  console.log('LIVE MODEL', metrics);
  win.close();
}).catch(error => {
  console.error(`实测未完成：${stage}。实测脚本未重复提交。`);
  if (error.message === 'incomplete') console.error('未获得完整终稿。');
  app.exit(1);
});
