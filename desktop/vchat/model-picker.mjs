const efforts = { default: '默认', low: '低', medium: '中', high: '高' };

export function bindModelPicker(signal, select, configure) {
  const get = id => document.getElementById(id);
  const trigger = get('runMode');
  const picker = get('modelPicker');
  const title = get('modelPickerTitle');
  const first = get('onlineChoice');
  const offline = get('offlineChoice');
  const manage = get('manageModels');
  const hint = get('modelHint');
  const STARS_KEY = 'threadfold.models.stars';
  const stars = new Set((() => {
    try {
      const raw = localStorage.getItem(STARS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string') : [];
    } catch { return []; }
  })());
  function saveStars() {
    try { localStorage.setItem(STARS_KEY, JSON.stringify([...stars])); }
    catch { /* In-memory fallback if storage is restricted. */ }
  }
  const visibleOption = '.model-option:not([hidden])';
  let current;

  const search = document.createElement('input');
  search.id = 'modelSearch';
  search.type = 'search';
  search.autofocus = true;
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.ariaLabel = search.placeholder = '搜索模型或服务地址';
  const list = document.createElement('div');
  list.id = 'modelList';
  search.setAttribute('aria-controls', list.id);
  const empty = document.createElement('small');
  empty.id = 'modelEmpty';
  empty.role = 'status';
  empty.textContent = '没有匹配的模型';

  const strength = document.createElement('div');
  strength.id = 'reasoningEffort';
  strength.role = 'group';
  strength.ariaLabel = '思考强度';
  for (const [value, label] of Object.entries(efforts)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.dataset.effort = value;
    strength.append(button);
  }

  function paintStar(star, id, active) {
    star.ariaPressed = String(active);
    star.textContent = active ? '★' : '☆';
    star.ariaLabel = `常用模型 · ${id}`;
    star.title = `${active ? '取消常用' : '设为常用'} · ${id}`;
  }

  function orderRows(group) {
    const rows = [...group.querySelectorAll('.model-row')];
    const pinned = row => row.lastElementChild.ariaPressed === 'true';
    rows.sort((a, b) => pinned(b) - pinned(a) || a.dataset.index - b.dataset.index);
    group.append(...rows);
  }

  function filter() {
    const query = search.value.trim().toLowerCase();
    // Keep the search field still as this bottom-anchored list shrinks.
    if (!query) list.style.height = '';
    else if (!list.style.height) list.style.height = `${list.offsetHeight}px`;
    for (const group of list.querySelectorAll('section')) {
      const match = group.dataset.provider.toLowerCase().includes(query);
      let found = false;
      for (const button of group.querySelectorAll('.model-option')) {
        button.hidden = !match && !button.textContent.toLowerCase().includes(query);
        button.parentElement.hidden = button.hidden;
        if (!button.hidden) found = true;
      }
      group.hidden = !found;
    }
    empty.hidden = !!list.querySelector('section:not([hidden])');
    list.scrollTop = 0;
  }
  search.addEventListener('input', filter, { signal });
  picker.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open') return;
    if (search.value) {
      search.value = '';
      filter();
    } else {
      list.scrollTop = 0;
    }
  }, { signal });

  function close() {
    picker.hidePopover();
    trigger.focus({ preventScroll: true });
  }
  trigger.addEventListener('contextmenu', event => {
    if (trigger.disabled) return;
    event.preventDefault();
    if (!picker.matches(':popover-open')) picker.showPopover();
    (search.isConnected ? search : offline).focus();
  }, { signal });
  picker.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const group = button.closest('section');
    if (button.classList.contains('model-star')) {
      const id = button.previousElementSibling.textContent;
      const key = JSON.stringify([group.dataset.provider, id]);
      if (!stars.delete(key)) stars.add(key);
      saveStars();
      paintStar(button, id, stars.has(key));
      orderRows(group);
      return button.focus();
    }
    close();
    if (button === manage) return configure();
    if (button.ariaPressed === 'true') return;
    if (button === offline) return select(false);
    const { provider, modelId } = current;
    const { effort } = button.dataset;
    if (effort) return select({ provider, modelId, reasoningEffort: effort === 'default' ? null : effort });
    const address = group.dataset.provider;
    if (group.dataset.pending) return configure({ provider: address, modelId: button.textContent });
    const service = current.providers.find(item => item.provider === address);
    const index = button.parentElement.dataset.index;
    const reasoningEffort = Array.isArray(service.efforts) ? service.efforts[index] : service.reasoningEffort;
    return select({ provider: address, modelId: button.textContent, reasoningEffort: reasoningEffort ?? null });
  }, { signal });

  picker.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    const { key, target } = event;
    if (key === 'Escape') {
      event.preventDefault();
      if (!search.value) return close();
      search.value = '';
      filter();
      return search.focus();
    }
    if (target === search && key === 'Enter') {
      event.preventDefault();
      return list.querySelector(visibleOption)?.click();
    }
    const horizontal = strength.contains(target);
    const previous = horizontal ? 'ArrowLeft' : 'ArrowUp';
    const next = horizontal ? 'ArrowRight' : 'ArrowDown';
    if (key !== previous && key !== next && (target === search || (key !== 'Home' && key !== 'End'))) return;
    event.preventDefault();
    const items = horizontal ? [...strength.children] : [...list.querySelectorAll(visibleOption), offline, manage];
    const i = items.indexOf(target.matches('.model-star') ? target.previousElementSibling : target);
    if (key === 'Home') return items[0].focus();
    if (key === 'End') return items.at(-1).focus();
    if (key === next) return items[(i + 1) % items.length].focus();
    if (!horizontal && i === 0 && search.isConnected) return search.focus();
    items.at(i > 0 ? i - 1 : -1).focus();
  }, { signal });
  signal.addEventListener('abort', () => picker.hidePopover(), { once: true });

  return function update(state, catalog) {
    const wasOpen = picker.matches(':popover-open');
    const savedQuery = wasOpen ? search.value : '';
    const restoreSearch = wasOpen && document.activeElement === search;
    current = state;
    const { online, modelId, provider, providers: authorized = [], reasoningEffort } = state;
    const providers = [];
    const seen = new Set();
    for (const item of catalog) {
      const ids = item.modelIds ?? [item.modelId];
      const local = authorized.find(service => service.provider === item.baseUrl);
      seen.add(item.baseUrl);
      providers.push({
        provider: item.baseUrl,
        modelIds: ids,
        efforts: item.efforts ?? local?.efforts,
        reasoningEffort: item.reasoningEffort,
        pending: !item.ready && !local,
      });
    }
    for (const local of authorized) {
      if (!seen.has(local.provider)) providers.push({ ...local, pending: false });
    }
    current = { ...state, providers };
    const label = online ? modelId : offline.textContent;
    trigger.firstElementChild.textContent = online && reasoningEffort ? `${label} · ${efforts[reasoningEffort]}` : label;
    trigger.title = trigger.ariaLabel = `选择模型 · ${label}` +
      (online ? ` · ${provider} · 思考强度：${efforts[reasoningEffort ?? 'default']}` : '');
    offline.ariaPressed = String(!online);
    offline.autofocus = !providers.length;
    hint.hidden = !!providers.length;
    search.value = savedQuery;
    empty.hidden = true;
    list.style.height = '';
    list.replaceChildren();
    if (!providers.length) {
      first.hidden = true;
      first.textContent = '';
      first.removeAttribute('title');
      first.ariaPressed = 'false';
      picker.replaceChildren(title, first, offline, manage, hint);
      return;
    }

    for (const [i, service] of providers.entries()) {
      const group = document.createElement('section');
      group.role = 'group';
      group.ariaLabel = group.dataset.provider = service.provider;
      const heading = document.createElement('small');
      if (service.pending) group.dataset.pending = 'true';
      heading.title = service.provider;
      heading.textContent = service.pending ? `需输入密钥 · ${service.provider}` : service.provider;
      group.append(heading);
      for (const [j, id] of service.modelIds.entries()) {
        const button = i === 0 && j === 0 ? first : document.createElement('button');
        button.type = 'button';
        button.className = 'model-option';
        button.hidden = false;
        button.title = button.textContent = id;
        button.ariaPressed = String(!!online && provider === service.provider && modelId === id);
        const star = document.createElement('button');
        star.type = 'button';
        star.className = 'model-star';
        paintStar(star, id, stars.has(JSON.stringify([service.provider, id])));
        const row = document.createElement('div');
        row.className = 'model-row';
        row.dataset.index = j;
        row.append(button, star);
        group.append(row);
      }
      orderRows(group);
      list.append(group);
    }
    for (const button of strength.children) {
      button.disabled = !online;
      button.ariaPressed = String(button.dataset.effort === (reasoningEffort ?? 'default'));
    }
    list.append(empty);
    picker.replaceChildren(title, search, list, offline, manage, strength, hint);
    if (savedQuery) filter();
    if (restoreSearch) search.focus({ preventScroll: true });
  };
}
