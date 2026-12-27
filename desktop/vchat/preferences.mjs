const get = id => document.getElementById(id);

export function bindPreferences(signal) {
  const on = (node, type, fn) => node.addEventListener(type, fn, { signal });
  const dialog = get('preferences');
  // showModal restores the invoking button or the focused editor on close.
  const trigger = get('nextUiAccountSettingsBtn');
  const toggle = () => {
    if (dialog.open) return dialog.close();
    if (document.querySelector('dialog:modal')) return;
    const gear = trigger.firstElementChild.getBoundingClientRect();
    // Ctrl+, also works when the rail is collapsed.
    const x = gear.width ? gear.left + gear.width / 2 : 0;
    const y = gear.height ? gear.top + gear.height / 2 : innerHeight;
    dialog.style.setProperty('--source-x', (x - innerWidth / 2) + 'px');
    dialog.style.setProperty('--source-y', (y - innerHeight / 2) + 'px');
    dialog.showModal();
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

  // Only these selects persist. The HTML options define both valid values and defaults.
  function restore(select, key) {
    try {
      const saved = localStorage.getItem(key);
      if (saved !== null) {
        for (const option of select.options) {
          if (option.value === saved) { option.selected = true; break; }
        }
      }
    } catch { /* Storage unavailable: keep the HTML default. */ }
  }
  function save(key, value) {
    try { localStorage.setItem(key, value); }
    catch { /* Keep the selection for this window. */ }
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

  const choice = get('themeChoice');
  const palette = get('palette');
  const base = document.querySelector('link[href="style.css"]');
  const defaultSheet = [...base.sheet.cssRules].find(rule => rule.href?.endsWith('/styles/themes.css')).styleSheet;
  const defaultTheme = '深海溟月';
  on(palette, 'load', () => { if (palette.hasAttribute('href')) defaultSheet.disabled = true; });
  on(palette, 'error', () => {
    choice.value = defaultTheme;
    changePalette();
  });
  const changePalette = bind(choice, value => {
    if (value === defaultTheme) {
      palette.removeAttribute('href');
      defaultSheet.disabled = false;
    } else {
      palette.href = `styles/themes/themes${encodeURIComponent(value)}.css`;
    }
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

  const scene = get('agentScene');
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
  return (id, order) => {
    sceneKey = `threadfold.preferences.agentScene.${id}`;
    // The first assistant inherits the theme. Space later skies by the golden angle.
    automatic = order === '1' ? 'theme' : (282 + (order - 2) * 137.508) % 360;
    scene.disabled = false;
    scene.value = 'auto';
    restore(scene, sceneKey);
    paintScene();
  };
}
