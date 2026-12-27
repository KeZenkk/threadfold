const get = id => document.getElementById(id);

export function bindNavigation(signal) {
  const on = (node, type, fn) => node.addEventListener(type, fn, { signal });
  const sidebar = get('sidebar');
  const tabs = [...sidebar.querySelectorAll('.sidebar-tab-button')];
  function show(key, focus = false) {
    for (const tab of tabs) {
      const selected = tab.dataset.tab === key;
      const panel = get(tab.getAttribute('aria-controls'));
      tab.classList.toggle('active', selected);
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panel.classList.toggle('active', selected);
      panel.hidden = !selected;
      panel.setAttribute('aria-hidden', String(!selected));
      if (selected && focus) tab.focus();
    }
  }
  for (const [i, tab] of tabs.entries()) {
    tab.setAttribute('role', 'tab');
    const name = tab.dataset.tab;
    tab.setAttribute('aria-controls', 'tabContent' + name[0].toUpperCase() + name.slice(1));
    on(tab, 'click', () => show(name, true));
    on(tab, 'keydown', event => {
      const positions = { Home: 0, End: tabs.length - 1, ArrowLeft: i - 1, ArrowRight: (i + 1) % tabs.length };
      if (!Object.hasOwn(positions, event.key)) return;
      event.preventDefault();
      tabs.at(positions[event.key]).click();
    });
  }
  show('agents');
  function open(key) {
    if (sidebar.hidden) get('toggleSidebarModeBtn').click();
    show(key, true);
  }
  on(get('nextUiHomeTab'), 'click', () => get('messageInput').focus());
  on(get('showTopics'), 'click', () => open('topics'));
  on(get('quickNewTopicBtn'), 'click', () => get('createTopic').click());
  for (const id of ['nextUiAccountSettingsBtn', 'nextUiAccountMenuTrigger', 'nextUiThemeStoreBtn']) {
    on(get(id), 'click', () => { open('settings'); get('themeChoice').focus(); });
  }
  for (const key of ['Agent', 'Topic']) {
    const kind = key.toLowerCase();
    const header = get(kind + 'SearchInput').closest('.agents-header,.topics-header-container');
    const trigger = get('nextUi' + key + 'SearchTrigger');
    const input = get(kind + 'SearchInput');
    const list = get(kind + 'List');
    function filter() {
      const query = input.value.trim().toLowerCase();
      for (const li of list.children) li.hidden = !li.querySelector('button').title.toLowerCase().includes(query);
    }
    function search(active) {
      header.classList.toggle('is-searching', active);
      trigger.setAttribute('aria-expanded', String(active));
      if (!active) { input.value = ''; filter(); }
      (active ? input : trigger).focus();
    }
    on(trigger, 'click', () => search(true));
    on(get('nextUi' + key + 'SearchClose'), 'click', () => search(false));
    on(input, 'input', filter);
    on(input, 'keydown', e => { if (e.key === 'Escape' && !e.isComposing) { e.stopPropagation(); search(false); } });
    const observer = new MutationObserver(() => { if (input.value) filter(); });
    observer.observe(list, { subtree: true, childList: true, attributes: true, attributeFilter: ['title'] });
    signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  }
  const theme = get('themeToggle');
  const night = get('nightMode');
  function setNight(dark) {
    document.body.classList.toggle('dark-theme', dark);
    document.body.classList.toggle('light-theme', !dark);
    document.body.dataset.vcpTheme = dark ? 'dark' : 'light';
    night.checked = dark;
    theme.setAttribute('aria-pressed', String(!dark));
    theme.title = dark ? '切换到浅色主题' : '切换到深色主题';
    theme.querySelector('span').textContent = dark ? 'light_mode' : 'dark_mode';
  }
  on(theme, 'click', () => setNight(!night.checked));
  on(night, 'change', () => setNight(night.checked));
  const choice = get('themeChoice');
  const palettes = new Set([...choice.options].map(item => item.value));
  const base = document.querySelector('link[href="style.css"]');
  const themeSheet = () => [...base.sheet.cssRules].find(rule => rule.href?.endsWith('/styles/themes.css'))?.styleSheet;
  const palette = get('palette');
  on(choice, 'change', () => {
    const value = choice.value;
    if (!palettes.has(value)) return;
    if (value === '深海溟月') {
      palette.removeAttribute('href');
      themeSheet().disabled = false;
      return;
    }
    palette.href = `styles/themes/themes${encodeURIComponent(value)}.css`;
  });
  on(palette, 'load', () => { if (palette.hasAttribute('href')) themeSheet().disabled = true; });
  on(palette, 'error', () => { choice.value = '深海溟月'; themeSheet().disabled = false; });
  on(get('messageMode'), 'change', e => document.body.classList.toggle('chat-presentation-messenger', e.target.value === 'messenger'));
  const resizer = get('resizerLeft');
  on(resizer, 'pointerdown', e => { if (e.button === 0) resizer.setPointerCapture(e.pointerId); });
  on(resizer, 'pointermove', e => {
    if (resizer.hasPointerCapture(e.pointerId)) {
      const px = Math.max(212, Math.min(innerWidth * 0.42, e.clientX));
      document.documentElement.style.setProperty('--local-sidebar-width', `${px}px`);
    }
  });
  for (const command of ['minimize', 'maximize', 'close']) {
    const id = 'nextUi' + command[0].toUpperCase() + command.slice(1) + 'Btn';
    on(get(id), 'click', () => window.windowControls[command]());
  }
}
