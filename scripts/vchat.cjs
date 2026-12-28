'use strict';

// node scripts/vchat.cjs [--check [--shots <已有目录>]]
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtempSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const runSmoke = require('./run-smoke.cjs');

if (!process.versions.electron) {
  const { values } = require('node:util').parseArgs({ options: {
    check: { type: 'boolean' }, shots: { type: 'string' }
  } });
  const args = values.check ? ['--check'] : [];
  if (values.shots !== undefined) {
    assert(values.check && statSync(values.shots).isDirectory(), '--shots 需配合 --check 并指定已有目录');
    args.push(`--shots=${resolve(values.shots)}`);
  }
  return runSmoke(__filename, {
    prefix: 'threadfold-vchat-', timeout: values.check ? 60000 : 0, args,
  });
}

const { app, BrowserWindow, dialog, screen } = require('electron');
const { openWindow } = require('../desktop/main.cjs');
const checking = app.commandLine.hasSwitch('check');
const shots = app.commandLine.getSwitchValue('shots');
async function previewDirectory(api, reopened) {
  if (!reopened) {
    const add = async promise => {
      const result = await promise;
      if (!result?.id) throw new Error(result?.error ?? 'missing directory entry');
      return result;
    };
    const first = await add(api.createAgent('青岚'));
    const second = await add(api.createAgent('星野'));
    await add(api.createTopic(first.id, '随想录'));
    const draft = await add(api.createTopic(first.id, '草稿'));
    await add(api.createTopic(second.id, '随想录'));
    if ((await api.renameTopic(second.id, draft.id, '错误归属')).error !== 'FORBIDDEN') {
      throw new Error('跨角色改名未拒绝');
    }
    const renamed = await add(api.renameTopic(first.id, draft.id, '创作手记'));
    if (renamed.scope !== draft.scope) throw new Error('改名改变话题身份');
  }
  const list = { agents: api.listAgents(), topics: api.listAgents().flatMap(a => api.listTopics(a.id)) };
  const added = reopened ? ['<已改名>', '独立空白稿', '首发不取名'] : [];
  assert.deepEqual(list.topics.slice(3).map(item => item.name), added);
  if (list.agents.length !== (reopened ? 4 : 2) || list.topics.length !== 3 + added.length || list.topics[1].name !== '创作手记' ||
      list.topics[0].name !== list.topics[2].name || list.topics[0].scope === list.topics[2].scope) {
    throw new Error('目录数据不一致');
  }
  return list;
}

app.enableSandbox();
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {}); // 检查期间销毁原窗，再从同一临时历史重开。

async function open(root, reopened, display) {
  const { openRegistry } = await import('../runtime/registry.mjs');
  await previewDirectory(await openRegistry(root), reopened);
  const stateFile = join(root, 'window-state.json');
  if (checking && !reopened) writeFileSync(stateFile, JSON.stringify({ width: 2200, height: 1520, zoom: 2 }));
  const win = checking ? await openWindow(root, root, root, display)
    : await openWindow(root, root);
  const closed = once(win, 'closed');
  if (checking) {
    assert.equal(screen.getDisplayMatching(win.getBounds()).id, display.id, 'VChat 测试屏');
    const wc = win.webContents;
    // Keep focus-dependent effects testable without activating the native window.
    wc.debugger.attach();
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    const adjusted = Math.sqrt(1.2);
    async function ctrl(keyCode, expected) {
      for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode, modifiers: ['control'] });
      for (let i = 0; i < 100 && Math.abs(wc.getZoomFactor() - expected) > 0.001; i++) await delay(20);
      assert(Math.abs(wc.getZoomFactor() - expected) < 0.001, `Ctrl+${keyCode}: ${wc.getZoomFactor()}`);
    }
    if (reopened) {
      const saved = JSON.parse(require('node:fs').readFileSync(stateFile, 'utf8'));
      assert(!('zoom' in saved));
      assert(Math.abs(saved.manualZoom - adjusted) < 0.001);
      assert.equal(wc.getZoomFactor(), saved.manualZoom);
      const target = screen.getDisplayMatching(win.getBounds());
      assert.equal(target.id, saved.lastDisplayId);
      const frame = saved.displays[target.id];
      assert(frame.maximized && win.isMaximized());
      win.unmaximize();
      const normal = win.getNormalBounds();
      for (const key of ['x', 'y', 'width', 'height']) {
        const origin = key === 'x' || key === 'y' ? target.workArea[key] : 0;
        assert(Math.abs(normal[key] - origin - frame[key]) <= 1,
          `还原外框 ${key}: ${JSON.stringify({ normal, frame, origin, scale: target.scaleFactor })}`);
      }
      await ctrl('0', 1);
      console.log('PASS restored display / normal bounds / maximize / manual zoom / Ctrl+0');
    }
    assert.equal(wc.getZoomFactor(), 1, '旧自动 zoom 或手动重置不应放大界面');
    win.setContentSize(1100, 760);
    await checkPage(wc, reopened);
    if (!reopened) {
      const area = display.workArea;
      win.setBounds({ x: area.x + 40, y: area.y + 30, width: 800, height: 600 });
      await ctrl('=', adjusted);
      win.maximize();
    }
    win.close();
  }
  await closed;
  if (checking && reopened) {
    assert.equal(JSON.parse(require('node:fs').readFileSync(stateFile, 'utf8')).manualZoom, 1, 'Ctrl+0 后应持久化 100%');
  }
}
async function checkPage(wc, reopened) {
  // 只传入固定的页面操作及 JSON 数据，不把测试能力挂到 window 上。
  wc.setBackgroundThrottling(false);
  const js = (fn, ...args) => wc.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  async function wait(condition, ...args) {
    for (let i = 0; i < 160; i++) {
      if (await js(condition, ...args)) return;
      await delay(50);
    }
    throw new Error(`等待超时: ${condition} / ${await js(() => document.querySelector('#status').textContent)}`);
  }
  const darkWater = () => {
    const light = document.querySelector('.water-light path');
    return !light.getAnimations().length && +getComputedStyle(light).opacity === 0;
  };
  async function checkGlint(name) {
    await wait(() => document.hasFocus());
    const point = await js(scene => {
      const dark = document.body.classList.contains('dark-theme');
      const [w,h,u,v,align] = scene === 'star' ? [1600,1000,1250,292,.5] :
        dark ? [1536,1024,924,356,.44] : [1536,1024,945,352,.46];
      const k = Math.max(innerWidth / w, innerHeight / h);
      return { x: Math.round(innerWidth / 2 + (u - w / 2) * k), y: Math.round((innerHeight - h*k)*align + v*k),
        active: document.hasFocus() && !matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active), (prefers-reduced-transparency: reduce)').matches };
    }, name);
    const tap = dx => {
      for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: point.x + dx, y: point.y, button: 'left', clickCount: 1 });
    };
    wc.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
    await js(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
    assert(await js(darkWater), '移过高光不应出现鼠标阴影');
    tap(-55);
    assert(await js(darkWater), '空白处不亮');
    await wait(({ x, y }) => [x, x + 8].every(px => document.elementFromPoint(px, y)?.matches('#chatMessages, .chat-messages-container')), point);
    tap(8);
    const peak = await js(() => {
      const light = document.querySelector('.water-light path');
      const animations = light.getAnimations();
      if (!animations.length) return null;
      const [a] = animations;
      a.pause(); a.currentTime = 110;
      const r = light.getBoundingClientRect();
      return { count: animations.length, x: r.x + r.width / 2, y: r.y + r.height / 2,
        width: r.width, opacity: +getComputedStyle(light).opacity };
    });
    console.log('glint', name, point, peak);
    if (!point.active) return assert.equal(peak, null);
    assert(peak && peak.count === 1 && peak.opacity > .7 && peak.width < 32 &&
      Math.hypot(peak.x - point.x, peak.y - point.y) < 2, '只在画中高光原位闪烁');
    await shot(name);
    await js(() => document.querySelector('.water-light path').getAnimations()[0].play());
    await wait(darkWater);
  }
  const settled = selector => wait(s => !document.querySelector(s).getAnimations({ subtree: true })
    .some(a => a instanceof window.CSSTransition && a.playState === 'running'), selector);
  async function checkSlide(pane, trigger) {
    const result = await js((id, toggle) => {
      const node = document.getElementById(id);
      const x = () => node.getBoundingClientRect().left;
      const click = () => document.getElementById(toggle).click();
      click();
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) return 'reduced';
      const slide = node.getAnimations().find(a => /^(margin-|translate)/.test(a.transitionProperty));
      if (!slide) return 'missing';
      slide.pause();
      const start = x();
      slide.currentTime = slide.effect.getComputedTiming().duration / 3;
      const middle = x();
      click();
      const reversed = x();
      click();
      return { start, middle, reversed };
    }, pane, trigger);
    await settled('#' + pane);
    const end = await js(id => document.getElementById(id).getBoundingClientRect().left, pane);
    console.log('slide', pane, result, end);
    if (result !== 'reduced') {
      assert.notEqual(result, 'missing');
      assert((result.start - result.middle) * (result.middle - end) > 0, '面板必须经过中间位置');
      assert(Math.abs(result.middle - result.reversed) < 2, '中断不得跳回端点');
      const progress = (result.middle - result.start) / (end - result.start);
      assert(progress > .25 && progress < .7, '侧栏前三分之一不可冲到终点');
    }
  }
  async function shot(name) {
    if (!shots) return;
    console.log('capture', name, await js(() => [innerWidth, innerHeight, devicePixelRatio]), wc.getZoomFactor());
    await js(async () => {
      await document.fonts.ready;
      // 等主题过渡结束，不等流式回复的无限曲线。
      await document.activeViewTransition?.finished;
      const animations = document.getAnimations().filter(a => a.playState === 'running' &&
        Number.isFinite(a.effect.getComputedTiming().endTime));
      await Promise.race([Promise.allSettled(animations.map(a => a.finished)),
        new Promise(resolve => setTimeout(resolve, 1500))]);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    writeFileSync(join(shots, name + '.png'), (await wc.capturePage()).toPNG());
  }
  const click = (selector, index = 0) => js((s, i) => document.querySelectorAll(s)[i].click(), selector, index);
  const select = async index => {
    await click('#agentList button', index);
    await click('#topicList button');
  };
  const type = text => js(value => {
    const input = document.querySelector('#messageInput');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, text);
  const draft = () => js(() => document.querySelector('#messageInput').value);
  const idle = () => document.querySelector('#status').dataset.phase === 'idle' &&
    document.querySelector('#stop').hidden && document.querySelector('#retry').hidden;
  const running = () => document.querySelector('#status').dataset.phase === 'running' &&
    !document.querySelector('#stop').hidden && document.querySelector('#retry').hidden &&
    document.querySelector('#chatMessages .assistant .md-content')?.textContent.startsWith('离线回声 ·');
  const checkLight = async active => {
    const state = await js(() => {
      const light = document.querySelector('.composer-tool-light');
      const status = document.querySelector('#status');
      const forced = matchMedia('(forced-colors: active)').matches;
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      const animations = light.getAnimations({ subtree: true });
      return {
        visible: light.getBoundingClientRect().height > 0,
        moving: animations.some(a => a.animationName === 'vcp-composer-split-out' && a.playState === 'running'),
        count: animations.length, forced, reduced,
        live: status.role === 'status' && !!status.textContent,
        clipped: getComputedStyle(status).clipPath !== 'none',
        running: status.dataset.phase === 'running',
        replying: status.textContent === '正在回复' && status.clientWidth >= status.scrollWidth && status.clientHeight > 0 &&
          !document.getElementById('stop').hidden && !document.getElementById('stop').disabled,
        idle: status.dataset.phase === 'idle' && !status.classList.contains('attention'),
        mode: document.getElementById('runMode').innerText,
        modeVisible: !!document.getElementById('runMode').getClientRects().length,
      };
    });
    assert.equal(state.visible, active, JSON.stringify(state));
    assert(state.live && state.clipped === state.idle, JSON.stringify(state));
    if (state.running) assert(state.replying, JSON.stringify(state));
    assert.equal(state.modeVisible, state.idle, JSON.stringify(state));
    if (state.idle) assert.equal(state.mode, '离线回声');
    if (active && !state.forced && !state.reduced) assert(state.moving, JSON.stringify(state));
    else assert.equal(state.count, 0, JSON.stringify(state));
  };
  const question = '沿着山脊，云层一点点散开。远处的湖面倒映着星光，风穿过松林，带来细碎的回声。'.repeat(4);
  const rich = ['**星野笔记** · 抛物线', '$$y=x^2$$', '```js\nconst y = x * x;\n```',
    '<em>静态</em> :smile:', '<script>window.unsafe=true</script>', '<<<[TOOL_REQUEST]>>> fake',
    '<img src="https://vchat.invalid/pixel" onerror="window.unsafe=true">'].join('\n\n');

  assert(await js(() => typeof require === 'undefined' && typeof process === 'undefined'));
  assert.equal(await js(async () => (await window.fold.snapshot('../other')).error), 'INVALID');
  await wait(() => !document.getElementById('createAgent').disabled);
  assert.equal(await js(() => document.querySelectorAll('#agentList button').length), reopened ? 4 : 2);
  // Keep physical pointer motion out of the scripted sweep, including the initial selection.
  if (!reopened) BrowserWindow.fromWebContents(wc).setIgnoreMouseEvents(true);
  await select(0);
  await wait(idle);
  if (!reopened) {
    assert.equal(await js(() => document.querySelectorAll('#chatMessages .md-content').length), 0);
    assert(await js(() => ['themeToggle', 'toggleSidebarModeBtn', 'sendMessageBtn', 'stop'].every(id => {
      const button = document.getElementById(id);
      return button.ariaLabel && button.title && [...button.querySelectorAll('svg')].every(svg => svg.ariaHidden === 'true');
    })), '图标按钮须保留可访问名称和提示');
    await settled('#sidebar');
    assert(await js(() => {
      const title = getComputedStyle(document.querySelector('.chat-header'));
      const r = title.borderTopLeftRadius;
      return parseFloat(r) > 0 && [title.borderTopRightRadius, title.borderBottomLeftRadius, title.borderBottomRightRadius].every(x => x === r) &&
        document.querySelector('.water-light').getBoundingClientRect().width > 0;
    }), '圆角标题或反光层不可见');
    const away = { type: 'mouseMove', x: 90, y: 170 };
    wc.sendInputEvent(away);
    await wait(darkWater);
    await shot('empty');
    await checkGlint('sea');
    wc.sendInputEvent(away);
    BrowserWindow.fromWebContents(wc).setIgnoreMouseEvents(false);
    await click('#toggleSidebarModeBtn');
    await settled('#sidebar');
    await checkSlide('sidebar', 'toggleSidebarModeBtn');
    for (const section of ['agents', 'topics']) {
      const trigger = `[data-section="${section}"]`;
      await click(trigger);
      await settled('#sidebar');
      const layout = await js(async () => {
        // Discrete display and the list's auto-height must have reached a painted frame.
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const list = document.getElementById('agentList');
        const last = (list.hidden ? document.querySelector('.agents-header') : list.lastElementChild).getBoundingClientRect();
        const top = document.querySelector('.topics-header-container').getBoundingClientRect().top;
        return { gap: top - last.bottom, height: last.height, top, display: getComputedStyle(list).display };
      });
      assert(layout.height > 0 && layout.gap >= 0 && layout.gap < 36, `${section} 折叠后标题间距异常: ${JSON.stringify(layout)}`);
      await shot(`fold-${section}`);
      await click(trigger);
      await settled('#sidebar');
    }
    assert(await js(async () => {
      await document.fonts.ready;
      const el = id => document.getElementById(id);
      const visible = id => el(id).getBoundingClientRect().width > 0;
      const ui = [document.title, document.body.textContent, ...Array.from(document.querySelectorAll('[title],[aria-label],[alt]'),
        x => [x.title, x.ariaLabel, x.alt].join(' '))].join(' ');
      if (/VCP|VChat|Threadfold|折页|Nova|语义级打穿/i.test(ui) || document.querySelector('.next-ui-empty-brand,.next-ui-sidebar-brand,img,canvas')) return false;
      if (!['nextUiTopbar','createAgent','messageInput','sendMessageBtn','toggleSidebarModeBtn'].every(visible)) return false;
      const input = el('railQuery');
      input.focus();
      input.value = '青岚';
      input.dispatchEvent(new Event('input'));
      if (!visible('railQuery') || !el('agentList').lastElementChild.hidden) return false;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      if (input.value || el('topicList').firstElementChild.hidden) return false;
      el('showTopics').click();
      if (!visible('createTopic') || !visible('createAgent')) return false;
      el('nextUiAccountSettingsBtn').click();
      if (!el('preferences').matches(':modal') || !visible('sendKey') || visible('agentScene') ||
          !el('modelPanel').hidden || el('modelTab').disabled || el('artTab').disabled) return false;
      document.querySelector('.pref-nav [aria-controls="prefAppearance"]').click();
      if (visible('sendKey')) return false;
      const choice = el('agentScene');
      if (!visible('agentScene') || choice.disabled || el('themeChoice') || el('palette')) return false;
      const scenes = ['theme', '282', '182', '28', 'auto'];
      if (choice.length !== scenes.length) return false;
      for (const value of scenes) {
        choice.value = value;
        choice.dispatchEvent(new Event('change'));
        const light = document.querySelector('.water-light path');
        if (getComputedStyle(light).fill === 'none' || +getComputedStyle(light).opacity || light.getAnimations().length) {
          throw new Error('切换主题时高光应静止：' + value);
        }
        const sea = value === 'theme' || value === 'auto';
        const style = getComputedStyle(document.body);
        if (choice.value !== value || !style.backgroundImage.includes(sea ? 'mingyue-shallows-light' : 'moonfold.svg') ||
            style.getPropertyValue('--sky-hue').trim() !== (sea ? '' : value)) throw new Error('主题未切换：' + value);
      }
      el('closePreferences').click();
      if (el('preferences').open) return false;
      el('themeToggle').click();
      el('themeToggle').click();
      return el('agentList').lastElementChild.hidden === false && document.body.dataset.vcpTheme === 'light';
    }), '主窗可见性、去标识、搜索、页签或主题切换异常');
    await click('#topicList button', 1);
    await wait(idle);
    await type('第二个话题');
    assert(await js(() => {
      const card = document.querySelector('.chat-input-card');
      const input = document.getElementById('messageInput');
      input.focus();
      const inner = getComputedStyle(input);
      if (inner.outlineStyle !== 'none' || inner.boxShadow !== 'none') {
        throw new Error(`矩形内框: ${inner.outline}, ${inner.boxShadow}`);
      }
      const ring = getComputedStyle(card);
      if (input.matches(':focus-visible') && (ring.outlineStyle !== 'solid' || !parseFloat(ring.borderRadius))) {
        throw new Error('输入卡片缺少圆角焦点提示');
      }
      const edge = getComputedStyle(card, '::after');
      const send = document.getElementById('sendMessageBtn');
      return !send.disabled && send.getBoundingClientRect().width >= 36 &&
        !edge.backgroundImage.includes('linear-gradient') && edge.animationName === 'none';
    }), '输入框不得在聚焦时显示彩带或缩小发送热区');
    await shot('composer');
    const ripple = await js(() => {
      if (matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)').matches) return 'reduced';
      if (!document.hasFocus()) return 'inactive';
      const input = document.getElementById('messageInput');
      const card = input.closest('.chat-input-card');
      const box = input.getBoundingClientRect();
      input.setSelectionRange(1, 3);
      for (const x of [.3, .65]) input.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, isPrimary: true, clientX: box.left + box.width * x, clientY: box.top + box.height / 2,
      }));
      const waves = card.getAnimations({ subtree: true }).filter(a => a.effect.target === card && a.effect.pseudoElement === '::after');
      if (waves.length !== 1) return { waves: waves.length, glint: card.style.getPropertyValue('--glint') };
      waves[0].pause();
      waves[0].currentTime = waves[0].effect.getTiming().duration / 5;
      const alpha = Number(getComputedStyle(card, '::after').opacity);
      if (!alpha || input.selectionStart !== 1 || input.selectionEnd !== 3 || input.getBoundingClientRect().x !== box.x) return { alpha, start: input.selectionStart, end: input.selectionEnd, x: box.x, after: input.getBoundingClientRect().x };
      return alpha;
    });
    console.log('ripple opacity', ripple);
    assert(typeof ripple === 'number' || ripple === 'reduced' || ripple === 'inactive', JSON.stringify(ripple));
    if (typeof ripple === 'number') {
      await shot('ripple');
      await js(() => document.querySelector('.chat-input-card').getAnimations({ subtree: true }).find(a => a.effect.pseudoElement === '::after')?.play());
    }
    const scenery = () => js(() => getComputedStyle(document.body).backgroundImage);
    const sea = await scenery();
    await select(1);
    await wait(idle);
    assert.match(await scenery(), /moonfold\.svg/);
    await shot('moonfold');
    await click('#agentList button', 0);
    assert.equal(await scenery(), sea);
    await wait(idle);
    assert.equal(await draft(), '第二个话题');
    assert.equal(await js(() => document.querySelector('#topicList [aria-current]')?.title), '创作手记');
    await click('#topicList button', 0);
    await wait(idle);
    assert.equal(await draft(), '');
    await type(question);
    assert(await js(() => {
      const input = document.getElementById('messageInput');
      for (const option of [{ isComposing: true }, { shiftKey: true }]) {
        const key = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...option });
        if (!input.dispatchEvent(key)) return false;
      }
      return document.getElementById('status').dataset.phase === 'idle' && document.getElementById('stop').hidden;
    }), '输入法确认与换行不能触发发送，空闲时不应保留动效');
    await click('#sendMessageBtn');
    await wait(running);
    assert(await js(() => {
      const stop = document.getElementById('stop');
      const observer = new MutationObserver(() => {});
      observer.observe(document.getElementById('chatMessages'), { childList:true, subtree:true, characterData:true });
      const input = document.getElementById('messageInput');
      input.value = '保留青岚的草稿';
      input.dispatchEvent(new Event('input', { bubbles:true }));
      const writes = observer.takeRecords().length;
      observer.disconnect();
      return stop.getBoundingClientRect().width > 0 && writes === 0;
    }), '忙时可停止，编辑草稿不重写历史');
    await click('#toggleInspector');
    await settled('.water-light');
    assert(await js(darkWater), '流式时仅保留壁纸，交互光应熄灭');
    assert(await js(async () => {
      const svg = document.querySelector('.water-light');
      let writes = 0;
      const observer = new MutationObserver(changes => { writes += changes.length; });
      observer.observe(svg, { subtree: true, attributes: true, childList: true });
      document.querySelector('.chat-messages-container').dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse' }));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      observer.disconnect();
      return writes === 0 && getComputedStyle(svg).pointerEvents === 'none' && !svg.getAnimations({ subtree: true }).length;
    }), '回复期间鼠标移动不应改写反光层');
    await checkLight(true);
    await shot('stream');
    assert(await js(async () => {
      const style = getComputedStyle(document.querySelector('#inspectorHome .portrait'));
      const image = new Image();
      image.src = new URL('desktop/vchat/assets/portrait.svg', document.baseURI).href;
      await image.decode();
      return style.backgroundImage.includes(image.src) && style.maskImage.includes('linear-gradient');
    }), '立绘必须能解码，且应用了渐隐遮罩');
    await select(1);
    await wait(idle);
    assert(await js(() => !document.getElementById('vcpSidePane').hidden &&
      document.getElementById('toggleInspector').ariaExpanded === 'true' &&
      document.getElementById('detailAgent').textContent === '星野' &&
      !document.getElementById('inspectorHome').hidden), '切助手应保留右栏并更新详情');
    await click('#hideInspector');
    await checkLight(false);
    assert.equal(await draft(), '');
    assert.equal(await js(() => document.querySelectorAll('#chatMessages .md-content').length), 0);
    await type(rich);
    await select(0);
    await wait(running);
    assert.equal(await draft(), '保留青岚的草稿');
    await checkLight(true);
    await click('#stop');
    await wait(idle);
    await checkLight(false);
  }
  assert.equal(await draft(), reopened ? '' : '保留青岚的草稿');
  assert.equal(await js(() => document.querySelectorAll('#chatMessages .md-content').length), 1);
  assert.equal(await js(() => document.querySelector(
    '#chatMessages .user[data-state="cancelled"] .md-content p')?.textContent), question);
  await select(1);
  await wait(idle);
  assert.equal(await draft(), reopened ? '' : rich);
  if (!reopened) {
    await js(() => {
      const input = document.getElementById('messageInput');
      input.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', cancelable:true }));
    });
    await wait(running);
    assert(await js(async () => {
      const root = document.getElementById('chatMessages');
      const bubble = root.querySelector('.assistant');
      if (bubble.dataset.state !== 'completed') await new Promise((resolve, reject) => {
        const observer = new MutationObserver(() => {
          if (bubble.dataset.state === 'running' && bubble.isConnected) return;
          if (bubble.dataset.state === 'saving' && bubble.isConnected) return;
          observer.disconnect();
          clearTimeout(timer);
          resolve();
        });
        const timer = setTimeout(() => {
          observer.disconnect();
          reject(new Error('未结算: ' + bubble.dataset.state));
        }, 10000);
        observer.observe(root, { attributes:true, childList:true, subtree:true });
      });
      return bubble === root.querySelector('.assistant') && bubble.dataset.state === 'completed';
    }), '活动稿应原位提交并完成');
    await wait(idle);
    await checkLight(false);
    assert.equal(await draft(), '');
  }
  assert(await js(async count => {
    await document.fonts.ready;
    await new Promise(resolve => setTimeout(resolve, 0));
    const chat = document.querySelector('#chatMessages');
    const answer = chat.querySelector('.assistant[data-state="completed"] .md-content');
    return chat.querySelectorAll('.md-content').length === count &&
      chat.querySelector('.user em')?.textContent === '静态' && chat.querySelector('.user').textContent.includes('😄') &&
      chat.querySelector('.user .md-content strong')?.textContent === '星野笔记' &&
      answer?.textContent.startsWith('离线回声 ·') && answer.querySelector('strong')?.textContent === '星野笔记' &&
      answer.querySelector('pre code .hljs-keyword')?.textContent === 'const' && answer.querySelector('.katex') &&
      !chat.querySelector('img[src], [onerror], script') && !window.unsafe;
  }, 2), '终稿富文本、消息数量或安全检查失败');
  if (!reopened) {
    const checkTheme = light => js(isLight => {
      const toggle = document.getElementById('themeToggle');
      return document.body.classList.contains(isLight ? 'light-theme' : 'dark-theme') &&
        toggle.ariaPressed === String(isLight) && toggle.title === (isLight ? '切换到深色主题' : '切换到浅色主题') &&
        toggle.querySelector('span').textContent === (isLight ? 'dark_mode' : 'light_mode') &&
        document.body.dataset.vcpTheme === (isLight ? 'light' : 'dark');
    }, light);
    assert(await checkTheme(true));
    await click('#themeToggle');
    await wait(() => document.body.classList.contains('dark-theme'));
    assert(await checkTheme(false));
    await shot('chat');
    if (shots && !reopened) {
      await js(async () => {
        const { mountMessages } = await import(new URL('./desktop/vchat/render/index.mjs', document.baseURI).href);
        const chat = document.getElementById('chatMessages');
        const fixture = document.createElement('div');
        fixture.id = 'visualFixture';
        fixture.className = 'chat-messages';
        chat.style.display = 'none';
        chat.after(fixture);
        const view = mountMessages(fixture, chat.parentElement);
        fixture.dispose = () => { view.dispose(); fixture.remove(); chat.style.removeProperty('display'); };
        const cards = [['#52dfc3','北岸','潮位 1.24 m'],['#85beff','南湾','潮位 1.18 m'],['#c1a2ff','星港','潮位 0.93 m']];
        const text = '<article style="background:linear-gradient(120deg,#0a1727,#152039);color:#ecf4ff;padding:24px;border-radius:16px">' +
          '<div style="color:#8fb4dc;font-size:12px;letter-spacing:3px">OCEAN   /   03　 ·　 DEMO</div>' +
          '<div style="font-size:25px;font-weight:700;margin:12px 0">近岸潮汐观测</div>' +
          '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px">' +
          cards.map(([color,name,value]) => `<div style="background:#ffffff09;padding:14px;border-radius:10px;border-top:2px solid ${color}"><b style="color:${color}">${name}</b><div style="margin-top:6px">${value}</div></div>`).join('') + '</div>' +
          '<svg viewBox="0 0 560 160"><path d="M90 42H470 M280 42V100" stroke="#6888ad" stroke-width="2"/>' +
          cards.map(([color], i) => `<circle cx="${90+i*190}" cy="42" r="7" fill="${color}"/>`).join('') +
          '<rect x="185" y="90" width="190" height="52" rx="12" fill="#243958"/><text x="280" y="121" font-size="16" fill="white" text-anchor="middle">海岸观测中心</text>' +
          '<g transform="translate(280 42)"><g><path d="M0 -16L4 -6H-4Z" fill="white"/><animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="1.1s" repeatCount="indefinite"/></g></g></svg>' +
          '<div style="font-size:13px;color:#91afce">模拟数据　·　三座测站在线，观测链路正常</div></article>';
        view.update([{ scope:'local/demo', runId:'card', role:'assistant', state:'completed', text }]);
        const chart = fixture.querySelector('.visual-card :is(img,canvas)');
        if (!chart || fixture.querySelectorAll('.visual-card b').length !== 3) throw Error('视觉卡片未挂载');
        if (chart.decode) await chart.decode();
      });
      await shot('visual-card');
      await js(() => document.getElementById('visualFixture').dispose());
    }
    await click('#toggleInspector');
    await wait(() => document.querySelector('#detailAgent').textContent === '星野' && !document.getElementById('vcpSidePane').hidden);
    const scene = await js(async () => {
      const art = getComputedStyle(document.querySelector('#inspectorHome .portrait'));
      const image = new Image();
      image.src = new URL('desktop/vchat/assets/wallpaper/moonfold.svg', document.baseURI).href;
      await image.decode();
      return { cover: art.backgroundImage, sky: getComputedStyle(document.body).backgroundImage,
        src: image.src, mask: art.maskImage };
    });
    assert.match(scene.mask, /linear-gradient/);
    assert(scene.cover.includes(scene.src), JSON.stringify(scene));
    assert.equal(scene.sky, scene.cover, '月岭需同步出现在主窗和右栏');
    await shot('inspector-dark');
    await click('#hideInspector');
    const genie = opening => js(isOpen => {
      const panel = document.getElementById('preferences');
      document.getElementById(isOpen ? 'nextUiAccountSettingsBtn' : 'closePreferences').click();
      if (matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)').matches) return 'reduced';
      const move = panel.getAnimations().find(a => a.transitionProperty === '--fold');
      if (!move) return { missing: isOpen };
      move.pause();
      const x = t => {
        move.currentTime = t * move.effect.getTiming().duration;
        return panel.getBoundingClientRect().left;
      };
      const start = x(0);
      const middle = x(.18);
      if (getComputedStyle(panel).clipPath === 'none') return { missing: 'neck' };
      const xs = [start, middle, x(.95)];
      if (isOpen) x(.35);
      else move.play();
      return xs;
    }, opening).then(xs => {
      if (xs !== 'reduced') assert(opening ? xs[0] < xs[1] && xs[1] < xs[2] : xs[0] > xs[1] && xs[1] > xs[2], JSON.stringify(xs));
      return xs;
    });
    const enter = await genie(true);
    console.log('settings enter', enter);
    if (enter !== 'reduced') assert((enter[1] - enter[0]) / (enter[2] - enter[0]) < .3, '设置起步过快');
    await shot('settings-unfold');
    await js(() => document.getElementById('preferences').getAnimations().find(a => a.transitionProperty === '--fold')?.play());
    await settled('#preferences');
    assert(await js(() => {
      const r = document.getElementById('preferences').getBoundingClientRect();
      return Math.abs(r.left + r.right - innerWidth) < 2 && Math.abs(r.top + r.bottom - innerHeight) < 2;
    }), '设置终点必须为窗口正中');
    await shot('settings');
    for (const [keyCode, id] of [['', 'prefGeneral'], ['Down', 'prefAppearance'], ['Right', 'prefArt'],
      ['End', 'prefKeys'], ['Home', 'prefGeneral']]) {
      if (keyCode) for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode });
      await wait(page => document.activeElement.matches(`.pref-nav [aria-controls="${page}"][aria-current="page"]`), id);
      assert(await js(page => {
        const nav = document.querySelector('.pref-nav');
        const body = document.getElementById(page);
        const rect = body.getBoundingClientRect();
        const menu = nav.getBoundingClientRect();
        return nav.querySelectorAll('[aria-current]').length === 1 &&
          [...nav.children].every(button => {
            const panel = document.getElementById(button.getAttribute('aria-controls'));
            return panel.hidden === (panel !== body) && !!panel.getClientRects().length === (panel === body);
          }) && rect.width > 0 && rect.height > 0 && Math.abs(menu.right - rect.left) <= 1 &&
          Math.abs(menu.top - rect.top) <= 1 && Math.abs(menu.bottom - rect.bottom) <= 1;
      }, id), `设置单页或菜单错位：${id}`);
    }
    console.log('settings leave', await genie(false));
    await settled('#preferences');
    // HTMLElement.click() bypasses the modal backdrop; exercise Chromium hit testing.
    const center = selector => js(s => {
      const r = document.querySelector(s).getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }, selector);
    const press = (start, end = start) => {
      wc.sendInputEvent({ type: 'mouseDown', ...start, button: 'left', clickCount: 1 });
      if (end !== start) wc.sendInputEvent({ type: 'mouseMove', ...end, modifiers: ['leftButtonDown'] });
      wc.sendInputEvent({ type: 'mouseUp', ...end, button: 'left', clickCount: 1 });
    };
    const gear = await center('#nextUiAccountSettingsBtn > span');
    const outside = await center('#themeToggle');
    for (const target of [gear, outside]) {
      press(gear);
      await wait(() => document.querySelector('#preferences').matches(':modal'));
      await settled('#preferences');
      const inside = await center('#preferencesTitle');
      press(inside);
      press(inside, outside);
      assert(await js(() => document.querySelector('#preferences').open), '框内操作或拖出误关');
      press(target);
      await wait(() => !document.querySelector('#preferences').open);
      await settled('#preferences');
      assert(await js(() => document.activeElement.id === 'nextUiAccountSettingsBtn'), '焦点未归还齿轮');
      assert(await js(() => document.body.classList.contains('dark-theme')), '点击穿透遮罩');
    }
    await click('#themeToggle');
    await wait(() => document.body.classList.contains('light-theme'));
    await shot('light');
    await settled('#vcpSidePane');
    await checkSlide('vcpSidePane', 'toggleInspector');
    // Measure on pointermove itself: a delayed wallpaper can look correct after mouseup.
    for (const [id, dx] of [['resizerLeft', 32], ['resizerRight', -32]]) {
      const start = await center('#' + id);
      await js(id => {
        const handle = document.getElementById(id);
        const boxes = () => {
          const rect = selector => document.querySelector(selector).getBoundingClientRect();
          const mask = getComputedStyle(document.querySelector('.container'), '::before').maskSize;
          const header = rect('.chat-header');
          return { x: handle.getBoundingClientRect().left, mask: parseFloat(mask), left: rect('#sidebar').right,
            gaps: [header.left - rect('#sidebar').right, rect('#vcpSidePane').left - header.right] };
        };
        const before = boxes();
        handle.addEventListener('pointermove', function moved(event) {
          if (!handle.hasPointerCapture(event.pointerId)) return;
          handle.removeEventListener('pointermove', moved);
          const after = boxes();
          const style = getComputedStyle(handle);
          const grip = getComputedStyle(handle, '::after');
          handle.dataset.drag = JSON.stringify({ ...after, delta: after.x - before.x,
            bg: style.backgroundColor, blur: style.backdropFilter, grip: grip.height, control: style.getPropertyValue('--control').trim() });
        });
      }, id);
      press(start, { ...start, x: start.x + dx });
      await wait(id => !!document.getElementById(id).dataset.drag, id);
      const drag = await js(id => JSON.parse(document.getElementById(id).dataset.drag), id);
      console.log('drag', id, drag);
      assert(drag.bg === 'rgba(0, 0, 0, 0)' && drag.blur === 'none' && drag.grip === drag.control, JSON.stringify(drag));
      assert(Math.abs(drag.delta - dx) < 1 && Math.abs(drag.mask - drag.left) < 1 &&
        Math.abs(drag.gaps[0] - drag.gaps[1]) < 1, JSON.stringify(drag));
    }
    await shot('inspector-light');
    assert(await js(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = s => document.querySelector(s).getBoundingClientRect();
      const last = rect('#chatMessages > :last-child');
      const hero = rect('#inspectorHome .portrait');
      return last.bottom <= rect('.chat-messages-container').bottom + 1 &&
        hero.height > 0 && hero.bottom <= rect('#inspectorTitle').top + 1 &&
        rect('#inspectFolder').top > hero.bottom;
    }), '侧栏挤压末条或遮挡立绘');
    await click('#hideInspector');
  }
  async function change(id, name) {
    await click('#' + id);
    await js(value => {
      document.getElementById('entryName').value = value;
      document.getElementById('saveEntry').click();
      document.getElementById('saveEntry').click();
    }, name);
    await wait(() => !document.getElementById('directoryEditor').open);
  }
  if (!reopened) {
    await type('改名不丢稿');
    await change('createAgent', '临时');
    assert(await js(() => !document.querySelector('#messageInput').disabled && document.activeElement.id === 'messageInput' &&
      document.querySelector('#firstStep').hidden && !document.querySelector('#topicList').childElementCount &&
      document.querySelector('#sendMessageBtn').disabled && !document.querySelector('#chatMessages').childElementCount));
    assert(await js(darkWater), '新建助手时无入场扫光');
    await shot('first-topic');
    await js(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, cancelable: true }));
      if (!preferences.open || prefGeneral.hidden) throw new Error('快捷键未打开通用页');
      document.querySelector('.pref-nav [aria-controls="prefAppearance"]').click();
      const picker = document.getElementById('agentScene');
      picker.value = '28';
      picker.dispatchEvent(new Event('change'));
      closePreferences.click();
    });
    await settled('#preferences');
    await settled('#vcpSidePane');
    await shot('sunset');
    await checkGlint('star');
    await change('renameAgent', '潮汐');
    await click('#createTopic');
    assert(await js(() => !directoryEditor.open && document.activeElement === messageInput && topicList.childElementCount === 1 &&
      topicList.querySelector('.active [aria-current]')?.title === '新话题' && renameTopic.disabled));
    await type('潮汐的颜色。下一句不作标题');
    await click('#sendMessageBtn');
    await wait(() => document.querySelector('#chatMessages .assistant[data-state="completed"]'));
    assert(await js(() => topicList.childElementCount === 1 && topicName.textContent === '潮汐的颜色'));
    await type('新话题草稿');
    await change('renameTopic', '<已改名>');
    await js(() => {
      railQuery.value = '不匹配';
      railQuery.dispatchEvent(new Event('input'));
      document.querySelector('[data-section="topics"]').click();
    });
    await click('#quickNewTopicBtn');
    assert(await js(() => !directoryEditor.open && document.activeElement === messageInput && !messageInput.value &&
      !railQuery.value && !topicList.hidden && topicList.childElementCount === 2 && !chatMessages.childElementCount &&
      topicList.querySelectorAll('[aria-current]').length === 1 && topicList.querySelector('.active [aria-current]')?.title === '新话题' &&
      renameTopic.disabled && runMode.disabled));
    await type('独立空白稿');
    await click('#createTopic');
    assert.equal(await draft(), '独立空白稿');
    await click('#topicList button');
    await wait(idle);
    assert.equal(await draft(), '新话题草稿');
    await click('#topicList button', 1);
    assert.equal(await draft(), '独立空白稿');
    await js(() => { topicList.lastElementChild.dataset.probe = 'draft'; });
    await click('#sendMessageBtn');
    await wait(() => document.querySelector('#chatMessages .assistant[data-state="completed"]'));
    assert(await js(() => topicList.childElementCount === 2 && topicName.textContent === '独立空白稿' &&
      topicList.lastElementChild.dataset.probe === 'draft' && topicList.querySelector('[aria-current]').title === '独立空白稿' &&
      !chatMessages.textContent.includes('潮汐的颜色')));
    await click('#topicList button');
    await wait(idle);
    assert.equal(await draft(), '新话题草稿');
    await change('createAgent', '2');
    await type('首发不取名');
    assert.equal(await js(() => document.getElementById('agentScene').value), 'auto');
    await select(2);
    assert.equal(await js(() => document.getElementById('agentScene').value), '28');
    await wait(idle);
    assert.equal(await draft(), '新话题草稿');
    await click('#agentList button', 3);
    assert.equal(await draft(), '首发不取名');
    await click('#nextUiAccountSettingsBtn');
    await settled('#preferences');
    await click('#artTab');
    assert(await js(() => artTab.ariaCurrent === 'page' && agentArt.getClientRects().length &&
      prefGeneral.hidden && modelPanel.hidden), '助手图像未独立显示');
    for (const kind of ['Avatar', 'Cover']) {
      await wait(k => !document.getElementById('pick' + k).disabled, kind);
      await click('#pick' + kind);
      await wait(k => !document.getElementById('reset' + k).disabled, kind);
    }
    await js(async () => {
      for (const selector of ['#agentList .active .avatar', '#avatarPreview', '#coverPreview', '#inspectorHome .portrait']) {
        const style = getComputedStyle(document.querySelector(selector));
        const bg = selector.endsWith('.portrait') ? style.content : style.backgroundImage;
        if (!bg.includes('blob:')) throw new Error(selector + ': ' + document.getElementById('agentArt').innerText);
        const image = new Image();
        image.src = bg.slice(5, -2);
        await image.decode();
      }
    });
    await click('#closePreferences');
    await settled('#preferences');
    await settled('.water-light');
    assert.equal(await js(() => document.querySelectorAll('#topicList button').length), 0);
    assert(await js(() => {
      const send = document.getElementById('sendMessageBtn');
      send.click(); send.click();
      return send.disabled && document.getElementById('stop').hidden &&
        document.getElementById('messageInput').value === '首发不取名' &&
        document.querySelector('.composer-tool-light').getBoundingClientRect().height > 0;
    }), '提交当帧亮边，确认前保留草稿且不可重复发送或提前停止');
    await wait(() => document.querySelector('#chatMessages .assistant[data-state="completed"]')?.textContent.includes('首发不取名'));
    await select(1);
    await wait(idle);
    assert.equal(await draft(), '改名不丢稿');
    assert(await js(() => !document.querySelector('#chatMessages.has-agent-avatar, #inspectorHome.has-agent-cover')));
  }
  await select(2);
  await wait(idle);
  assert.equal(await draft(), reopened ? '' : '新话题草稿');
  assert(await js(() => document.querySelector('#currentChatAgentName').textContent === '潮汐' &&
    document.querySelector('#topicName').textContent === '<已改名>' && document.querySelector('#topicList').childElementCount === 2 &&
    document.querySelector('#chatMessages').textContent.includes('潮汐的颜色') && !document.querySelector('#chatMessages').textContent.includes('独立空白稿')));
  if (reopened) {
    await select(3);
    await wait(idle);
    assert(await js(() => document.querySelectorAll('#topicList button').length === 1 &&
      document.querySelectorAll('#chatMessages .user').length === 1 &&
      document.querySelector('#chatMessages .assistant').textContent.includes('首发不取名')));
    await select(2);
    await wait(idle);
    console.log('PASS REG / create / rename / empty agent / same-name isolation / reopen / first send once');
    await select(3);
    await wait(idle);
    await wait(() => document.querySelector('#inspectorHome.has-agent-cover') && document.querySelector('#chatMessages.has-agent-avatar .assistant .chat-avatar'));
    assert(await js(() => getComputedStyle(document.querySelector('.assistant .chat-avatar')).backgroundImage.includes('blob:') &&
      getComputedStyle(document.querySelector('#inspectorHome .portrait')).maskImage.includes('linear-gradient')));
    await click('#resetAvatar');
    await wait(() => !document.querySelector('#chatMessages.has-agent-avatar'));
    await click('#resetCover');
    await wait(() => !document.querySelector('#inspectorHome.has-agent-cover'));
    await select(2);
    await wait(idle);
    console.log('PASS agent avatar / cover / Blob decode / isolation / reopen / reset');
    await click('#pickImage');
    await wait(() => !!document.querySelector('#attachmentPreviewArea canvas'));
    await select(1);
    await wait(idle);
    assert(await js(() => !document.querySelector('#attachmentPreviewArea canvas')));
    const win = BrowserWindow.fromWebContents(wc);
    async function resize(width, height) {
      // Fractional display scaling rounds both the native frame and its content.
      win.setContentSize(width, height);
      const [w, h] = win.getContentSize();
      assert(Math.abs(width - w) <= 2 && Math.abs(height - h) <= 2, JSON.stringify({ width, height, w, h }));
      await wait((x, y) => Math.abs(innerWidth - x) <= 1 && Math.abs(innerHeight - y) <= 1, w, h);
      const actual = await js(() => [innerWidth, innerHeight, devicePixelRatio, matchMedia('(max-width: 768px)').matches]);
      console.log('viewport', width, height, actual);
      assert.equal(actual[3], width <= 768, '未覆盖侧栏响应式断点');
    }
    for (const width of [1100, 769, 768, 480, 620]) {
      await resize(width, 720);
      const hits = await js(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return ['toggleSidebarModeBtn', 'themeToggle', 'showTopics', 'quickNewTopicBtn', 'pickImage',
          'workspacePickerBtn', 'sendMessageBtn'].map(id => {
          const button = document.getElementById(id);
          const { x, y, width, height } = button.getBoundingClientRect();
          const target = document.elementFromPoint(x + width / 2, y + height / 2);
          return { id, width, height, hit: button.contains(target) };
        });
      });
      assert(hits.every(h => h.hit && h.width >= 36 && h.height >= 36), `${width}: ${JSON.stringify(hits)}`);
      const gap = await js(() => {
        const log = document.getElementById('chatMessages');
        return log.lastElementChild.getBoundingClientRect().bottom - log.parentElement.getBoundingClientRect().bottom;
      });
      assert(gap <= 1, `窗口 ${width}：末条超出视口 ${gap}px`);
    }
    await wait(() => innerWidth <= 760 && document.getElementById('sidebar').hidden);
    await shot('narrow');
    await checkSlide('vcpSidePane', 'toggleInspector');
    await shot('inspector-narrow');
    const covers = await js(async () => {
      const home = document.getElementById('inspectorHome');
      const art = home.querySelector('.portrait');
      const sizes = [];
      for (const [w, h] of [[320, 560], [560, 320]]) {
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillRect(0, 0, w, h);
        const url = URL.createObjectURL(await new Promise(resolve => canvas.toBlob(resolve)));
        try {
          const img = new Image();
          img.src = url;
          await img.decode();
          home.style.setProperty('--agent-cover', `url("${url}")`);
          home.classList.add('has-agent-cover');
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const box = art.getBoundingClientRect();
          const style = getComputedStyle(art);
          const stops = Array.from(style.maskImage.matchAll(/([\d.]+)%/g), m => Number(m[1]));
          if (style.objectFit !== 'contain' || !style.maskImage.includes('linear-gradient') ||
              !(stops[0] <= 45 && stops.at(-1) - stops[0] >= 45) ||
              Math.abs(box.top - home.getBoundingClientRect().top) > 1 || box.bottom > document.getElementById('inspectorTitle').getBoundingClientRect().top + 1) {
            throw new Error('自定义封面裁切或遮挡标题');
          }
          sizes.push([box.width, box.height]);
        } finally {
          home.classList.remove('has-agent-cover');
          home.style.removeProperty('--agent-cover');
          URL.revokeObjectURL(url);
        }
      }
      return sizes;
    });
    console.log('portrait / landscape', covers);
    assert(covers[0][1] > covers[0][0] * 564 / 768 && Math.abs(covers[1][1] - covers[1][0] * 320 / 560) < 1);
    await click('#hideInspector');
    await js(() => { document.getElementById('chatMessages').parentElement.scrollTop = 0; });
    await js(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await resize(620, 540);
    assert(await js(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const port = document.getElementById('chatMessages').parentElement;
      return port.scrollHeight > port.clientHeight && port.scrollTop === 0;
    }), '缩放打断了上翻阅读');
    await resize(620, 720);
    await checkSlide('sidebar', 'toggleSidebarModeBtn');
    await wait(() => !document.getElementById('sidebar').hidden);
    assert(await js(() => getComputedStyle(document.getElementById('sidebar')).backgroundColor !== 'rgba(0, 0, 0, 0)'),
      '窄窗侧栏不能透出底下的消息');
    for (const [tab, ids] of [['agents', ['createAgent', 'renameAgent']], ['topics', ['createTopic', 'renameTopic']]]) {
      const section = '[data-section="' + tab + '"]';
      await click(section);
      assert(await js(s => document.getElementById(document.querySelector(s).getAttribute('aria-controls')).hidden, section));
      await click(section);
      await settled('#sidebar');
      await shot('narrow-' + tab);
      const controls = await js(names => names.map(id => {
        const node = document.getElementById(id);
        const { x, y, width, height, right } = node.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        return { id, x, y, width, height, hit: hit?.outerHTML.slice(0, 80),
          reachable: width > 0 && x >= 0 && right <= innerWidth && node.contains(hit) };
      }), ids);
      assert(controls.every(item => item.reachable), JSON.stringify(controls));
    }
    await shot('narrow-sidebar');
    await click('#showTopics');
    assert(await js(() => {
      const key = (key, isComposing = false) => document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true }));
      const focused = name => document.activeElement.dataset.section === name && document.activeElement.ariaExpanded === 'true';
      if (!focused('topics')) return false;
      key('Home');
      if (!focused('agents')) return false;
      key('ArrowUp');
      if (!focused('topics')) return false;
      key('Escape', true);
      if (document.getElementById('sidebar').hidden) return false;
      key('Escape');
      return document.getElementById('sidebar').hidden && document.activeElement.id === 'toggleSidebarModeBtn';
    }), '侧栏焦点、页签切换或输入法 Esc 异常');
    console.log('PASS narrow sidebar / preview cleared on scope change');
    await settled('#sidebar');
    const tidePosition = () => js(() => {
      const style = getComputedStyle(document.body);
      const m = document.querySelector('.water-light').getScreenCTM();
      return [style.backgroundAttachment, style.backgroundPosition, style.backgroundSize, m.e, m.f, m.a, m.d];
    });
    const rest = await tidePosition();
    assert.deepEqual(rest.slice(0, 3), ['fixed, fixed', '50% 50%, 50% 50%', 'cover, cover']);
    await type('继续\n'.repeat(7));
    const typing = await tidePosition();
    await type('继续');
    await click('#sendMessageBtn');
    await wait(idle);
    assert(await js(() => document.querySelectorAll('#turns button').length === 2 &&
      document.querySelector('#chatMessages').parentElement.scrollTop === 0 &&
      !!document.querySelector('#turns button:first-child[aria-current]')), '上翻阅读时新增提问不应抢走定位');
    await js(() => {
      const port = document.querySelector('#chatMessages').parentElement;
      port.scrollTop = port.scrollHeight;
    });
    await wait(() => document.querySelector('#turns button:last-child[aria-current]') &&
      document.querySelectorAll('#turns button').length === 2);
    const bottom = await tidePosition();
    console.log('tide geometry', { rest, typing, bottom });
    assert.deepEqual(typing, rest, '多行输入不能挤动壁纸潮光');
    assert.deepEqual(bottom, rest, '消息增加及滚动不能带走壁纸潮光');
    const tick = await js(() => {
      const box = document.querySelector('#turns button').getBoundingClientRect();
      return { x: Math.round(box.right - 5), y: Math.round(box.top + box.height / 2) };
    });
    wc.sendInputEvent({ type: 'mouseMove', ...tick });
    await wait(() => document.querySelector('#turns .vcp-turn-nav-card:not([hidden])')?.textContent.includes('星野笔记'));
    await shot('turns');
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...tick, button: 'left', clickCount: 1 });
    await wait(() => document.querySelector('#turns button:first-child[aria-current]') &&
      document.querySelector('#chatMessages').parentElement.scrollTop < 50);
    assert.deepEqual(await tidePosition(), rest, '跳到首轮时壁纸潮光位置应保持不变');
    await select(2);
    await wait(idle);
    await click('#quickNewTopicBtn');
    assert(await js(() => !document.querySelector('#chatMessages').childElementCount &&
      document.querySelector('#turns').hidden && !document.querySelector('#turns button')));
    console.log('PASS turn navigation / preview / jump / empty scope');
  }
}

function fail(error) {
  console.error(error);
  app.exit(1);
}
process.on('unhandledRejection', fail);
app.whenReady().then(async () => {
  const root = mkdtempSync(join(tmpdir(), 'vchat-preview-'));
  try {
    if (checking) {
      setTimeout(() => fail(new Error('VChat check timed out')), 55000).unref();
      const file = join(root, 'sample.png');
      writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }
    const display = checking ? runSmoke.testDisplay() : undefined;
    await open(root, false, display);
    if (checking) {
      await open(root, true, display);
      console.log('PASS VChat / sandbox / scopes / drafts / stop / rich text / assistant themes / reopen');
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  app.exit(0);
}).catch(fail);
