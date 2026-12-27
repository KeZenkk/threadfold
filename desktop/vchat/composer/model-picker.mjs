const get = id => document.getElementById(id);

export function bindModelPicker(api, scopeFor, signal) {
  const popup = get('modelPicker');
  const trigger = get('runMode');
  const query = get('modelSearch');
  const list = get('modelList');
  const hint = get('modelHint');
  const offline = get('offlineChoice');
  const stars = new Set(); // Only opaque, live connection tokens. No provider data in storage.
  let rows = [], generation = 0;
  const on = (node, type, fn) => node.addEventListener(type, fn, { signal });
  const opened = () => popup.matches(':popover-open');
  const close = () => {
    popup.hidePopover();
    trigger.focus({ preventScroll: true });
  };
  const favorite = row => stars.has(row.token);
  function render(focusToken) {
    const match = query.value.trim().toLowerCase();
    const items = rows.filter(row => `${row.modelId} ${row.baseUrl}`.toLowerCase().includes(match));
    items.sort((a, b) => Number(favorite(b)) - Number(favorite(a)));
    hint.textContent = items.length ? '' : rows.length ? '没有匹配的模型' : '还没有连接，先添加服务商。';
    const fragment = document.createDocumentFragment();
    let focus;
    for (const row of items) {
      const line = document.createElement('div');
      const choice = document.createElement('button');
      const host = document.createElement('small');
      const star = document.createElement('button');
      choice.type = star.type = 'button';
      choice.textContent = row.modelId;
      host.textContent = row.baseUrl;
      choice.append(host);
      choice.ariaPressed = String(row.current && offline.ariaPressed === 'false');
      choice.onclick = () => select(row);
      star.className = 'model-star';
      star.textContent = favorite(row) ? '★' : '☆';
      star.title = `${favorite(row) ? '取消常用' : '设为常用'} · ${row.modelId}（本次连接）`;
      star.ariaLabel = star.title;
      star.onclick = () => {
        if (favorite(row)) stars.delete(row.token);
        else stars.add(row.token);
        render(row.token);
      };
      if (focusToken === row.token) focus = star;
      line.append(choice, star);
      fragment.append(line);
    }
    list.replaceChildren(fragment);
    focus?.focus();
  }
  async function select(row) {
    const scope = scopeFor();
    const ticket = generation;
    if (!scope || !opened() || popup.inert) return;
    const online = offline.ariaPressed === 'false';
    if ((!row && !online) || (row?.current && online)) return close();
    popup.inert = true;
    try {
      const result = row && !row.current ? await api.switchTo(scope, row.token) : await api.select(scope, !!row);
      if (ticket !== generation) return;
      if (result.ok) close();
      else hint.textContent = result.error;
    } catch {
      if (ticket === generation) hint.textContent = '切换失败，请重新打开菜单。';
    } finally {
      if (ticket === generation) {
        popup.inert = false;
        if (opened()) query.focus();
      }
    }
  }
  on(popup, 'beforetoggle', event => {
    ++generation;
    popup.inert = false;
    rows = [];
    list.replaceChildren();
    query.value = '';
    hint.textContent = '正在获取可用模型…';
    if (event.newState === 'open' && !scopeFor()) event.preventDefault();
  });
  on(popup, 'toggle', async () => {
    if (!opened()) return;
    const ticket = generation;
    query.focus();
    try {
      const result = await api.catalog(scopeFor());
      if (ticket !== generation || signal.aborted) return;
      if (result.error) { hint.textContent = result.error; return; }
      rows = result.rows;
      render();
    } catch {
      if (ticket === generation) hint.textContent = '模型列表暂不可用。';
    }
  });
  on(query, 'input', () => { if (rows.length) render(); });
  on(offline, 'click', () => select(null));
  on(get('manageModels'), 'click', () => { close(); get('nextUiAccountSettingsBtn').click(); });
  on(trigger, 'contextmenu', event => {
    event.preventDefault();
    if (!opened()) popup.showPopover();
    query.focus();
  });
  on(popup, 'keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && event.target === query) {
      event.preventDefault();
      list.querySelector('button')?.click();
    }
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const choices = [...list.querySelectorAll('button:not(.model-star)'), offline, get('manageModels')];
    const at = choices.indexOf(event.target);
    const next = at < 0 ? (event.key === 'ArrowUp' ? choices.length - 1 : 0) : at + (event.key === 'ArrowDown' ? 1 : -1);
    (choices[next] ?? query).focus();
  });
  signal.addEventListener('abort', () => popup.hidePopover(), { once: true });
}
