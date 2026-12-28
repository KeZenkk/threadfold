import { harnessChoices, transports, permissions, subscribeHarness, setHarnessField,
  addEndpoint, toggleEndpoint, removeEndpoint } from './harness-schema.mjs';
import { SHORTCUT_ACTIONS, formatShortcutParts, eventToShortcut, matchShortcut, setRecordingShortcut,
  setShortcut, resetShortcut, resetAllShortcuts, subscribeShortcuts } from './shortcuts.mjs';

const get = id => document.getElementById(id);

// The art owner creates and updates these nodes, including disabled and busy states.
function groupArtControls() {
  const art = get('agentArt');
  const status = document.createElement('div');
  status.id = 'artStatus';
  status.append(...art.querySelectorAll('[role="status"]'));
  art.append(status);
  for (const [source, display] of [['Avatar', 'Portrait'], ['Cover', 'Wallpaper']]) {
    const preview = get(source.toLowerCase() + 'Preview');
    const frame = document.createElement('span');
    frame.id = display.toLowerCase() + 'Preview';
    frame.className = 'art-frame';
    preview.replaceWith(frame);
    frame.append(preview);
    for (const [action, name] of [['pick', 'choose'], ['reset', 'clear']]) {
      const button = get(action + source);
      const label = document.createElement('span');
      label.id = name + display;
      label.textContent = button.textContent;
      button.replaceChildren(label);
    }
  }
}

function bindHarness(signal, on) {
  const controls = Object.entries(harnessChoices).map(([key, choices]) => {
    const select = get(key);
    select.replaceChildren(...choices.map(([value, label]) => new Option(label, value)));
    on(select, 'change', () => setHarnessField(key, select.value));
    return select;
  });
  const form = get('endpointForm');
  const list = get('endpointList');
  const status = get('endpointStatus');
  const transport = get('endpointTransport');
  const permission = get('endpointPermission');
  for (const [select, labels] of [[transport, transports], [permission, permissions]]) {
    select.replaceChildren(...Object.entries(labels).map(([value, label]) => new Option(label, value)));
  }
  function endpointRow(entry) {
    const row = document.createElement('li');
    row.dataset.id = entry.id;
    const info = document.createElement('span');
    info.textContent = entry.name;
    const details = document.createElement('small');
    details.textContent = `${transports[entry.transport]} · ${permissions[entry.permission]} · ${entry.target}`;
    info.append(details);
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.role = 'switch';
    toggle.ariaLabel = `启用 ${entry.name}`;
    toggle.checked = entry.enabled;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '移除';
    remove.ariaLabel = `移除 ${entry.name}`;
    row.append(info, toggle, remove);
    return row;
  }
  let displayed;
  const unsubscribe = subscribeHarness(state => {
    for (const control of controls) {
      if (control.value !== state[control.id]) control.value = state[control.id];
    }
    if (displayed === state.endpoints) return;
    displayed = state.endpoints;
    status.textContent = '';
    if (displayed.length) list.replaceChildren(...displayed.map(endpointRow));
    else {
      const empty = document.createElement('li');
      empty.className = 'endpoint-empty';
      empty.textContent = '尚未添加接口。填写上方信息，注册第一个工具服务。';
      list.replaceChildren(empty);
    }
  });
  signal.addEventListener('abort', unsubscribe, { once: true });
  on(form, 'submit', event => {
    event.preventDefault();
    try {
      addEndpoint({ name: get('endpointName').value, transport: transport.value,
        target: get('endpointTarget').value, permission: permission.value });
      form.reset();
      get('endpointName').focus();
    } catch (error) { status.textContent = error.message; }
  });
  on(list, 'change', event => {
    const row = event.target.closest('li');
    const index = Array.prototype.indexOf.call(list.children, row);
    toggleEndpoint(row.dataset.id);
    list.children[index].querySelector('input').focus();
  });
  on(list, 'click', event => {
    if (event.target.matches('button')) removeEndpoint(event.target.closest('li').dataset.id);
  });
}

function bindWebTools(signal, on) {
  const tools = window.foldWebTools;
  const openVault = get('openWebSearchVault');
  const clear = get('clearWebSearchKey');
  const badge = get('webSearchBadge');
  const status = get('webSearchStatus');
  on(openVault, 'click', () => {
    const tab = get('modelTab');
    if (tab && !tab.disabled) tab.click();
  });
  if (!tools) {
    openVault.disabled = true;
    status.textContent = '当前窗口不支持配置搜索密钥。';
    return;
  }
  const labels = { encrypted: '已加密就绪', session: '本窗口就绪', env: '环境变量就绪', none: '未配置' };
  function applyStatus(res, message = '') {
    if (!res || signal.aborted) return;
    if (res.error) {
      status.classList.add('is-error');
      status.textContent = res.error;
      return;
    }
    badge.textContent = labels[res.source] ?? '未配置';
    badge.classList.toggle('is-ready', Boolean(res.braveConfigured));
    clear.hidden = res.source !== 'encrypted' && res.source !== 'session';
    status.classList.remove('is-error');
    status.textContent = message;
    window.dispatchEvent(new CustomEvent('fold:webtools-changed', { detail: res }));
  }
  async function update(request, message = '') {
    let res;
    try { res = await request(); }
    catch {
      status.classList.add('is-error');
      status.textContent = '无法更新搜索密钥状态。';
      return;
    }
    applyStatus(res, message);
  }
  const unsubscribe = tools.onUpdated?.(res => applyStatus(res));
  if (unsubscribe) signal.addEventListener('abort', unsubscribe, { once: true });
  const refresh = () => update(() => tools.status());
  on(clear, 'click', () => update(() => tools.clearBraveKey(), '已清除本机保存的搜索密钥。'));
  refresh();
  return refresh;
}

function renderKeys(node, combo) {
  node.replaceChildren(...formatShortcutParts(combo).map(part => {
    const cap = document.createElement('kbd');
    cap.textContent = part;
    return cap;
  }));
}

function bindShortcuts(signal, on, dialog, trigger) {
  const status = get('shortcutStatus');
  const list = get('shortcutList');
  let active;
  function hint(text = '使用 Ctrl、⌘ 或 Alt 组合键，也可单独使用 F1 至 F12。', state = '') {
    status.dataset.state = state;
    status.textContent = text;
  }
  function stop() {
    if (!active) return;
    active.ariaPressed = 'false';
    active = null;
    setRecordingShortcut(false);
    hint();
  }
  function report(result, message) {
    if (!result.ok) {
      hint(`与「${result.conflictLabel}」冲突，请换一组按键`, 'conflict');
      return;
    }
    stop();
    hint(message);
  }
  const rows = SHORTCUT_ACTIONS.map(({ id, label, description, defaultCombo }) => {
    const row = document.createElement('li');
    const info = document.createElement('span');
    info.textContent = label;
    const detail = document.createElement('small');
    detail.textContent = description;
    info.append(detail);
    const record = document.createElement('button');
    record.type = 'button';
    record.className = 'shortcut-record-btn';
    record.dataset.action = id;
    record.ariaPressed = 'false';
    record.setAttribute('aria-describedby', status.id);
    on(record, 'click', () => {
      if (active === record) return stop();
      record.focus({ preventScroll: true });
      active = record;
      record.ariaPressed = 'true';
      setRecordingShortcut(true);
      hint('请按下新的组合键… 按 Esc 取消，Backspace 恢复该项默认', 'recording');
    });
    on(record, 'blur', stop);
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'shortcut-reset';
    reset.ariaLabel = reset.title = `恢复「${label}」默认快捷键`;
    reset.textContent = '↺';
    on(reset, 'click', () => {
      record.focus({ preventScroll: true });
      report(resetShortcut(id), `「${label}」已恢复默认`);
    });
    row.append(info, record, reset);
    list.append(row);
    return { id, label, defaultCombo, record, reset };
  });
  hint();
  const unsubscribe = subscribeShortcuts(bindings => {
    trigger.title = `设置 (${bindings.openSettings})`;
    for (const { id, label, defaultCombo, record, reset } of rows) {
      const combo = bindings[id];
      if (record.dataset.combo === combo) continue;
      record.dataset.combo = combo;
      record.ariaLabel = `修改「${label}」快捷键，当前为 ${combo}`;
      renderKeys(record, combo);
      reset.hidden = combo === defaultCombo;
    }
  });
  on(get('resetAllShortcuts'), 'click', () => {
    stop();
    resetAllShortcuts();
    hint('全部快捷键已恢复默认');
  });
  on(dialog, 'beforetoggle', stop);
  signal.addEventListener('abort', () => { stop(); unsubscribe(); }, { once: true });
  window.addEventListener('keydown', event => {
    if (!active || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    if (event.key === 'Escape') return stop();
    const id = active.dataset.action;
    if (event.key === 'Backspace') return report(resetShortcut(id), '已恢复该项默认快捷键');
    const combo = eventToShortcut(event);
    if (combo) report(setShortcut(id, combo), `已保存快捷键 ${combo}`);
  }, { capture: true, signal });
}

export function bindPreferences(signal, configure) {
  const on = (node, type, fn) => node.addEventListener(type, fn, { signal });
  const dialog = get('preferences');
  groupArtControls();
  bindHarness(signal, on);
  const refreshWebTools = bindWebTools(signal, on);
  // showModal restores the invoking button or the focused editor on close.
  const trigger = get('nextUiAccountSettingsBtn');
  bindShortcuts(signal, on, dialog, trigger);
  const nav = dialog.querySelector('.pref-nav');
  const buttons = [...nav.querySelectorAll('button[aria-controls]')];
  const artTab = get('artTab');
  const modelTab = get('modelTab');
  const scene = get('agentScene');
  artTab.disabled = scene.disabled = true;
  modelTab.disabled = !window.foldModel;
  let modelRequest;

  async function selectPage(button, preset) {
    for (const item of buttons) {
      get(item.getAttribute('aria-controls')).hidden = item !== button;
      if (item === button) item.ariaCurrent = 'page';
      else item.removeAttribute('aria-current');
    }
    button.focus();
    if (button.getAttribute('aria-controls') === 'prefCapabilities') refreshWebTools?.();
    // Preload hides the native view with its slot; only closing detaches it.
    if (button !== modelTab || modelRequest) return;
    const panel = get('modelPanel');
    panel.textContent = '';
    const request = modelRequest = configure(preset);
    const result = await request;
    if (modelRequest === request) {
      if (result?.error) {
        modelRequest = undefined;
        panel.textContent = result.error;
      } else {
        panel.textContent = '';
      }
    }
  }
  for (const button of buttons) on(button, 'click', () => selectPage(button));
  on(nav, 'keydown', event => {
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
    const enabled = buttons.filter(button => !button.disabled);
    const index = enabled.indexOf(event.target);
    let next;
    switch (event.key) {
      case 'Home': next = enabled[0]; break;
      case 'End': next = enabled.at(-1); break;
      case 'ArrowLeft': case 'ArrowUp': next = enabled.at(index - 1); break;
      case 'ArrowRight': case 'ArrowDown': next = enabled[(index + 1) % enabled.length]; break;
      default: return;
    }
    event.preventDefault();
    next.click();
  });
  function openSection(panelId = 'prefGeneral', preset) {
    const button = buttons.find(item => item.getAttribute('aria-controls') === panelId);
    if (!button || button.disabled) return;
    if (dialog.open) return selectPage(button, preset);
    if (document.querySelector('dialog:modal')) return;
    const gear = trigger.firstElementChild.getBoundingClientRect();
    // The settings shortcut also works when the rail is collapsed.
    const x = gear.width ? gear.left + gear.width / 2 : 0;
    const y = gear.height ? gear.top + gear.height / 2 : innerHeight;
    dialog.style.setProperty('--source-x', (x - innerWidth / 2) + 'px');
    dialog.style.setProperty('--source-y', (y - innerHeight / 2) + 'px');
    dialog.showModal();
    modelRequest = undefined;
    return selectPage(button, preset);
  }
  on(trigger, 'click', () => {
    // Give showModal a stable return target even if the window was inactive.
    // The keyboard shortcut still restores whichever editor was focused.
    trigger.focus({ preventScroll: true });
    openSection();
  });
  on(get('closePreferences'), 'click', () => dialog.close());
  on(document, 'keydown', event => {
    if (event.defaultPrevented || !matchShortcut(event, 'openSettings')) return;
    event.preventDefault();
    if (event.repeat) return;
    if (dialog.open) dialog.close();
    else openSection();
  });
  signal.addEventListener('abort', () => dialog.close(), { once: true });

  // Persist across restarts via foldPrefs (window-state.json) with localStorage session mirror.
  function readSaved(key) {
    try {
      const fromHost = window.foldPrefs?.get(key);
      if (fromHost !== null && fromHost !== undefined) return fromHost;
      return localStorage.getItem(key);
    } catch { return null; }
  }
  function restore(select, key) {
    const saved = readSaved(key);
    if (saved !== null) {
      for (const option of select.options) {
        if (option.value === saved) { option.selected = true; break; }
      }
    }
  }
  function save(key, value) {
    try {
      window.foldPrefs?.set(key, value);
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch { /* Keep the selection for this window. */ }
  }
  function bind(select, apply) {
    const key = `threadfold.preferences.${select.id}`;
    restore(select, key);
    apply(select.value);
    function change() {
      apply(select.value);
      save(key, select.value);
    }
    on(select, 'change', change);
    return change;
  }

  const theme = get('themeToggle');
  const night = get('nightMode');
  const system = matchMedia('(prefers-color-scheme: dark)');
  function applyNight(mode) {
    const dark = mode === 'dark' || (mode === 'system' && system.matches);
    document.body.classList.toggle('dark-theme', dark);
    document.body.classList.toggle('light-theme', !dark);
    document.body.dataset.vcpTheme = dark ? 'dark' : 'light';
    theme.ariaPressed = String(!dark);
    theme.title = dark ? '切换到浅色主题' : '切换到深色主题';
    theme.querySelector('span').textContent = dark ? 'light_mode' : 'dark_mode';
  }
  const changeNight = bind(night, applyNight);
  on(system, 'change', () => {
    if (night.value === 'system') applyNight(night.value);
  });
  on(theme, 'click', () => {
    night.value = document.body.dataset.vcpTheme === 'dark' ? 'light' : 'dark';
    changeNight();
  });

  bind(get('messageMode'), mode => {
    document.body.classList.toggle('chat-presentation-messenger', mode === 'messenger');
  });
  bind(get('textScale'), size => document.documentElement.style.setProperty('--body-size', `${size}px`));
  const sendKey = get('sendKey');
  const modifier = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl';
  bind(sendKey, key => {
    const modified = key === 'modifier';
    get('messageInput').placeholder = modified
      ? `输入消息，${modifier} + Enter 发送`
      : '输入消息，Shift + Enter 换行';
    renderKeys(get('sendShortcut'), modified ? `${modifier}+Enter` : 'Enter');
    renderKeys(get('newlineShortcut'), modified ? 'Enter' : 'Shift+Enter');
  });
  on(get('toggleSendKey'), 'click', () => {
    sendKey.value = sendKey.value === 'modifier' ? 'enter' : 'modifier';
    sendKey.dispatchEvent(new Event('change', { bubbles: true }));
  });

  let sceneKey, automatic;
  function paintScene() {
    const hue = scene.value === 'auto' ? automatic : scene.value;
    if (hue === 'theme') {
      delete document.body.dataset.scene;
      document.body.style.removeProperty('--sky-hue');
    } else {
      document.body.style.setProperty('--sky-hue', hue);
      document.body.dataset.scene = 'moonfold';
    }
  }
  on(scene, 'change', () => {
    paintScene();
    save(sceneKey, scene.value);
  });
  function selectAgent(id, order) {
    sceneKey = `threadfold.preferences.agentScene.${id}`;
    // The first assistant inherits the theme. Space later skies by the golden angle.
    automatic = order === '1' ? 'theme' : (282 + (order - 2) * 137.508) % 360;
    artTab.disabled = scene.disabled = false;
    modelTab.disabled = !window.foldModel;
    scene.value = 'auto';
    restore(scene, sceneKey);
    paintScene();
  }
  function removeAgent(id) {
    save(`threadfold.preferences.agentScene.${id}`, null);
  }
  function clearAgent() {
    sceneKey = undefined;
    artTab.disabled = scene.disabled = true;
    scene.value = 'auto';
    delete document.body.dataset.scene;
    document.body.style.removeProperty('--sky-hue');
  }
  return { selectAgent, removeAgent, clearAgent, openSection };
}
