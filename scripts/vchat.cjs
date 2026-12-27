'use strict';

// node scripts/vchat.cjs [--check [--shots <已有目录>]]
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtempSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

if (!process.versions.electron) {
  const { values } = require('node:util').parseArgs({ options: {
    check: { type: 'boolean' }, shots: { type: 'string' }
  } });
  const args = values.check ? ['--check'] : [];
  if (values.shots !== undefined) {
    assert(values.check && statSync(values.shots).isDirectory(), '--shots 需配合 --check 并指定已有目录');
    args.push(`--shots=${resolve(values.shots)}`);
  }
  return require('./run-smoke.cjs')(__filename, {
    prefix: 'threadfold-vchat-', timeout: values.check ? 60000 : 0, args,
  });
}

const { app, BrowserWindow, dialog } = require('electron');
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
  if (list.agents.length !== (reopened ? 4 : 2) || list.topics.length !== (reopened ? 5 : 3) || list.topics[1].name !== '创作手记' ||
      list.topics[0].name !== list.topics[2].name || list.topics[0].scope === list.topics[2].scope) {
    throw new Error('目录数据不一致');
  }
  return list;
}

app.enableSandbox();
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {}); // 检查期间销毁原窗，再从同一临时历史重开。

async function open(root, reopened) {
  const { openRegistry } = await import('../runtime/registry.mjs');
  await previewDirectory(await openRegistry(root), reopened);
  const win = await openWindow(root);
  const closed = once(win, 'closed');
  if (checking) {
    win.setContentSize(1100, 760);
    await checkPage(win.webContents, reopened);
    win.close();
  }
  await closed;
}
async function checkPage(wc, reopened) {
  // 只传入固定的页面操作及 JSON 数据，不把测试能力挂到 window 上。
  const js = (fn, ...args) => wc.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  async function wait(condition, ...args) {
    for (let i = 0; i < 160; i++) {
      if (await js(condition, ...args)) return;
      await delay(50);
    }
    throw new Error(`等待超时: ${condition} / ${await js(() => document.querySelector('#status').textContent)}`);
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
        idle: status.dataset.phase === 'idle' && !status.classList.contains('attention'),
        mode: document.getElementById('runMode').innerText,
        modeVisible: !!document.getElementById('runMode').getClientRects().length,
      };
    });
    assert.equal(state.visible, active, JSON.stringify(state));
    assert(state.live && state.clipped === (state.idle || (active && !state.forced)), JSON.stringify(state));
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
        document.querySelector('.thread-weave').getBoundingClientRect().width > 0;
    }), '圆角标题或空会话曲线不可见');
    const away = { type: 'mouseMove', x: 90, y: 170 };
    wc.sendInputEvent(away);
    await js(() => Promise.allSettled(document.querySelector('.thread-weave')
      .getAnimations({ subtree: true }).map(a => a.finished)).then(() => true));
    await shot('empty');
    const page = await js(() => {
      const svg = document.querySelector('.thread-weave');
      const p = new DOMPoint(-65, -5).matrixTransform(svg.getScreenCTM());
      return { x: Math.round(p.x), y: Math.round(p.y),
        active: document.hasFocus() && !matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)').matches,
        rows: [...svg.children].map(row => row.getAttribute('d')) };
    });
    wc.sendInputEvent({ type: 'mouseMove', x: page.x, y: page.y });
    const changed = rows => [...document.querySelector('.thread-weave').children]
      .map((row, i) => row.getAttribute('d') !== rows[i]);
    if (page.active) {
      await wait(rows => [...document.querySelector('.thread-weave').children]
        .some((row, i) => row.getAttribute('d') !== rows[i]), page.rows);
      await shot('hover');
    } else {
      await js(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
    }
    const moved = await js(changed, page.rows);
    assert.equal(moved.some(Boolean), page.active, '动效偏好与指针反馈不一致');
    assert(!moved.slice(moved.length / 2).some(Boolean), '左页扰动扩散到了右页');
    wc.sendInputEvent(away);
    await wait(rows => [...document.querySelector('.thread-weave').children]
      .every((row, i) => row.getAttribute('d') === rows[i]), page.rows);
    console.log('PASS page hover / return', moved.filter(Boolean).length, '/', moved.length);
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
      if (!el('preferences').matches(':modal')) return false;
      const choice = el('themeChoice');
      if (!visible('themeChoice') || choice.length !== 27) return false;
      const palette = el('palette');
      for (const option of choice.options) {
        if (option.value === '深海溟月') continue;
        const loaded = new Promise((resolve, reject) => {
          palette.onload = resolve;
          palette.onerror = () => reject(new Error('主题无法加载：' + option.value));
        });
        choice.value = option.value;
        choice.dispatchEvent(new Event('change'));
        await loaded;
        const layers = document.querySelectorAll('.thread-weave path');
        if (!layers.length || [...layers].some(path => getComputedStyle(path).stroke === 'none')) {
          throw new Error('主题缺少粒子色：' + option.value);
        }
        if (!palette.sheet?.cssRules.length || getComputedStyle(document.body).backgroundImage.includes('mingyue-')) {
          throw new Error('主题未切换：' + option.value);
        }
      }
      palette.onload = palette.onerror = null;
      choice.value = '深海溟月';
      choice.dispatchEvent(new Event('change'));
      if (!getComputedStyle(document.body).backgroundImage.includes('mingyue-shallows-light')) return false;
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
      document.getElementById('messageInput').focus();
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
    await settled('.thread-weave');
    assert(await js(() => {
      const weave = document.querySelector('.thread-weave');
      return !weave.getClientRects().length && !weave.getAnimations({ subtree: true }).length;
    }), '流式时仍在绘制空态折页');
    assert(await js(async () => {
      const svg = document.querySelector('.thread-weave');
      let writes = 0;
      const observer = new MutationObserver(changes => { writes += changes.length; });
      observer.observe(svg, { subtree: true, attributes: true, attributeFilter: ['d'] });
      svg.parentElement.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse' }));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      observer.disconnect();
      return writes === 0;
    }), '回复期间鼠标移动不应改写粒子');
    await checkLight(true);
    await shot('stream');
    assert(await js(async () => {
      const style = getComputedStyle(document.querySelector('#inspectorHome .portrait'));
      const image = new Image();
      image.src = new URL('assets/portrait.svg', document.baseURI).href;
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
    await click('#toggleInspector');
    await wait(() => document.querySelector('#detailAgent').textContent === '星野' && !document.getElementById('vcpSidePane').hidden);
    const scene = await js(async () => {
      const art = getComputedStyle(document.querySelector('#inspectorHome .portrait'));
      const image = new Image();
      image.src = new URL('assets/wallpaper/moonfold.svg', document.baseURI).href;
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
    const particles = await js(() => {
      const group = document.querySelector('.thread-weave');
      const paths = [...group.children];
      const animations = group.getAnimations({ subtree: true });
      if (document.hasFocus() && !matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)').matches) {
        if (!animations.length || animations.length !== paths.length) return null;
        for (const a of animations) { a.pause(); a.currentTime = 100; }
      }
      return { paths: paths.length, points: paths.reduce((n,p) => n + p.getAttribute('d').split('M').length - 1, 0), animations: animations.length };
    });
    assert(particles?.points > particles?.paths, '粒子入场缺失');
    console.log('particles', particles);
    if (particles.animations) {
      await shot('gather');
      await js(() => document.querySelector('.thread-weave').getAnimations({ subtree: true }).forEach(a => a.play()));
    }
    await shot('first-topic');
    assert(await js(() => document.querySelector('.thread-weave').getBoundingClientRect().width > 0));
    await js(() => {
      const picker = document.getElementById('agentScene');
      picker.value = '28';
      picker.dispatchEvent(new Event('change'));
    });
    await change('renameAgent', '潮汐');
    await change('createTopic', '随想录');
    await wait(idle);
    await type('新话题草稿');
    await change('renameTopic', '<未发送>');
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
    await settled('.thread-weave');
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
  }
  await select(2);
  await wait(idle);
  assert.equal(await draft(), reopened ? '' : '新话题草稿');
  assert(await js(() => document.querySelector('#currentChatAgentName').textContent === '潮汐' &&
    document.querySelector('#topicName').textContent === '<未发送>' && !document.querySelector('#chatMessages').childElementCount));
  if (reopened) {
    await select(3);
    await wait(idle);
    assert(await js(() => document.querySelectorAll('#topicList button').length === 1 &&
      document.querySelectorAll('#chatMessages .user').length === 1 &&
      document.querySelector('#chatMessages .assistant').textContent.includes('首发不取名')));
    await select(2);
    await wait(idle);
    console.log('PASS REG / create / rename / empty agent / same-name isolation / reopen / first send once');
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
    await select(2);
    await wait(idle);
    assert(await js(() => document.querySelector('#turns').hidden && !document.querySelector('#turns button')));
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
    await open(root, false);
    if (checking) {
      await open(root, true);
      console.log('PASS VChat / sandbox / scopes / drafts / stop / rich text / 27 themes / reopen');
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  app.exit(0);
}).catch(fail);
