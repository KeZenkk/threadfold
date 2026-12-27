const get = id => document.getElementById(id);

export function bindPreferences(signal, configure) {
  const on = (node, type, fn) => node.addEventListener(type, fn, { signal });
  const dialog = get('preferences');
  // showModal restores the invoking button or the focused editor on close.
  const trigger = get('nextUiAccountSettingsBtn');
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
  const toggle = (button = buttons[0], preset) => {
    if (dialog.open) return dialog.close();
    if (document.querySelector('dialog:modal')) return;
    const gear = trigger.firstElementChild.getBoundingClientRect();
    // Ctrl+, also works when the rail is collapsed.
    const x = gear.width ? gear.left + gear.width / 2 : 0;
    const y = gear.height ? gear.top + gear.height / 2 : innerHeight;
    dialog.style.setProperty('--source-x', (x - innerWidth / 2) + 'px');
    dialog.style.setProperty('--source-y', (y - innerHeight / 2) + 'px');
    dialog.showModal();
    modelRequest = undefined;
    selectPage(button, preset);
  };
  on(trigger, 'click', () => {
    // Give showModal a stable return target even if the window was inactive.
    // Ctrl+, still restores whichever editor was focused.
    trigger.focus({ preventScroll: true });
    toggle();
  });
  on(get('closePreferences'), 'click', () => dialog.close());
  on(document, 'keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key !== ',') return;
    event.preventDefault();
    toggle();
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
  bind(get('sendKey'), key => {
    get('messageInput').placeholder = key === 'modifier'
      ? `输入消息，${navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl'} + Enter 发送`
      : '输入消息，Shift + Enter 换行';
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
  return { selectAgent, removeAgent, clearAgent, openModel: preset => toggle(modelTab, preset) };
}
