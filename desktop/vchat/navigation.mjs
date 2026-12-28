const get = id => document.getElementById(id);

export function bindTurns(signal) {
  const log = get('chatMessages'), port = log.parentElement;
  const nav = get('turns'), list = nav.firstElementChild, card = nav.lastElementChild;
  const users = log.getElementsByClassName('user');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  let current, rows, draft;
  function track() {
    if (nav.hidden) return;
    const line = port.getBoundingClientRect().top + port.clientHeight * .25;
    let lo = 0, hi = users.length;
    if (port.scrollTop + port.clientHeight >= port.scrollHeight - 1) lo = hi - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (users[mid].getBoundingClientRect().top <= line) lo = mid;
      else hi = mid;
    }
    const next = list.children[lo];
    if (!next || next === current) return;
    current?.removeAttribute('aria-current');
    current = next;
    current.setAttribute('aria-current', 'location');
    if (!list.matches(':hover,:focus-within')) current.scrollIntoView({ block: 'nearest', container: 'nearest' });
  }
  function hide() { card.hidden = true; }
  function preview(event) {
    const button = event.target.closest('button');
    if (!button) return hide();
    // Use the row source, not the KaTeX visual and accessibility trees together.
    const index = Array.prototype.indexOf.call(log.children, users[button.dataset.turn]);
    const reply = rows[index + 1] ?? draft;
    card.firstElementChild.textContent = rows[index].text;
    card.lastElementChild.textContent = reply?.role === 'assistant' ? reply.text : '';
    card.hidden = false;
    const y = button.getBoundingClientRect().top - nav.getBoundingClientRect().top + button.offsetHeight / 2;
    const half = card.offsetHeight / 2;
    card.style.top = Math.max(half, Math.min(y, nav.clientHeight - half)) + 'px';
  }
  function update(next, tail) {
    draft = tail;
    if (next === rows) return;
    const previous = rows;
    rows = next;
    if (previous?.length === rows.length && previous.at(-1)?.runId === rows.at(-1)?.runId &&
        previous.at(-1)?.state === rows.at(-1)?.state) return;
    if (users.length === list.childElementCount) return;
    hide();
    card.firstElementChild.textContent = card.lastElementChild.textContent = '';
    while (list.childElementCount > users.length) list.lastElementChild.remove();
    for (let i = list.childElementCount; i < users.length; i++) {
      const button = document.createElement('button');
      button.className = 'vcp-turn-nav-item';
      button.dataset.turn = i;
      button.ariaLabel = `定位到第 ${i + 1} 次提问`;
      button.appendChild(document.createElement('span')).className = 'vcp-turn-nav-bar';
      list.append(button);
    }
    nav.hidden = !users.length;
    track();
  }
  const size = new ResizeObserver(track);
  size.observe(port);
  port.addEventListener('scroll', track, { signal, passive: true });
  for (const type of ['pointerover', 'focusin']) list.addEventListener(type, preview, { signal });
  for (const type of ['pointerleave', 'focusout', 'scroll']) list.addEventListener(type, hide, { signal });
  list.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    hide();
    users[button.dataset.turn].scrollIntoView({ block: 'start', behavior: reduce.matches ? 'instant' : 'smooth', container: 'nearest' });
  }, { signal });
  signal.addEventListener('abort', () => size.disconnect(), { once: true });
  return update;
}

export function bindNavigation(signal) {
  const on = (node, type, fn) => node.addEventListener(type, fn, { signal });
  const sidebar = get('sidebar');
  const sections = [...sidebar.querySelectorAll('button[data-section]')];
  const lists = sections.map(section => get(section.getAttribute('aria-controls')));
  function expand(section, open) {
    section.setAttribute('aria-expanded', String(open));
    get(section.getAttribute('aria-controls')).hidden = !open;
  }
  for (const [i, section] of sections.entries()) {
    on(section, 'click', () => expand(section, lists[i].hidden));
    on(section, 'keydown', event => {
      const positions = { Home: 0, End: -1, ArrowUp: i - 1, ArrowDown: (i + 1) % sections.length };
      if (!Object.hasOwn(positions, event.key)) return;
      event.preventDefault();
      sections.at(positions[event.key]).focus();
    });
  }
  on(get('showTopics'), 'click', () => {
    if (sidebar.hidden) get('toggleSidebarModeBtn').click();
    const topics = sections.find(section => section.dataset.section === 'topics');
    expand(topics, true);
    topics.focus();
  });
  on(get('quickNewTopicBtn'), 'click', () => get('createTopic').click());

  const search = get('railQuery');
  function filter() {
    const query = search.value.trim().toLowerCase();
    for (const list of lists) {
      for (const row of list.children) {
        row.hidden = !!query && !row.firstElementChild.title.toLowerCase().includes(query);
      }
    }
  }
  on(get('createTopic'), 'click', () => {
    expand(sections.find(section => section.dataset.section === 'topics'), true);
    if (search.value) {
      search.value = '';
      filter();
    }
  });
  on(search, 'input', filter);
  on(search, 'keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || !search.value) return;
    event.preventDefault();
    search.value = '';
    filter();
  });
  // Switching assistants replaces the topic rows; renaming updates the button title.
  const observer = new MutationObserver(() => { if (search.value) filter(); });
  for (const list of lists) {
    observer.observe(list, { subtree: true, childList: true, attributeFilter: ['title'] });
  }
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });

  function readStoredPx(key, min, max) {
    try {
      const raw = window.foldPrefs?.get(key) ?? localStorage.getItem(key);
      if (!raw) return null;
      const n = Number(raw);
      return Number.isFinite(n) ? Math.round(Math.min(max, Math.max(min, n))) : null;
    } catch { return null; }
  }
  function writeStoredPx(key, value) {
    try {
      window.foldPrefs?.set(key, value === null ? null : String(value));
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch { /* Keep width for current session. */ }
  }
  function resize(handle, pane, owner, property, direction, min, max, prefKey) {
    const initial = readStoredPx(prefKey, min, max);
    if (initial !== null) owner.style.setProperty(property, `${initial}px`);
    let origin, width, latest = null;
    on(handle, 'pointerdown', event => {
      if (!event.isPrimary || event.button !== 0) return;
      origin = event.clientX;
      width = pane.getBoundingClientRect().width;
      latest = null;
      handle.setPointerCapture(event.pointerId);
    });
    on(handle, 'pointermove', event => {
      if (!handle.hasPointerCapture(event.pointerId)) return;
      const delta = direction * (event.clientX - origin);
      latest = Math.round(Math.min(max, Math.max(min, width + delta)));
      owner.style.setProperty(property, `${latest}px`);
    });
    on(handle, 'pointerup', () => {
      if (latest !== null) writeStoredPx(prefKey, latest);
      latest = null;
    });
    on(handle, 'dblclick', () => {
      owner.style.removeProperty(property);
      writeStoredPx(prefKey, null);
    });
  }
  resize(get('resizerLeft'), sidebar, sidebar.parentElement, '--local-sidebar-width', 1, 200, 460, 'threadfold.preferences.sidebarWidth');
  const inspector = get('vcpSidePane');
  resize(get('resizerRight'), inspector, inspector, '--local-inspector-width', -1, 260, 560, 'threadfold.preferences.inspectorWidth');
  for (const command of ['minimize', 'maximize', 'close']) {
    const id = 'nextUi' + command[0].toUpperCase() + command.slice(1) + 'Btn';
    on(get(id), 'click', () => window.windowControls[command]());
  }
  const maxBtn = get('nextUiMaximizeBtn');
  if (maxBtn && window.windowControls?.onState) {
    const off = window.windowControls.onState(({ maximized }) => {
      maxBtn.ariaPressed = String(!!maximized);
      maxBtn.title = maxBtn.ariaLabel = maximized ? '还原窗口' : '最大化窗口';
    });
    signal.addEventListener('abort', off, { once: true });
  }
}
