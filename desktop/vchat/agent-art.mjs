const get = id => document.getElementById(id);

function element(tag, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function artRow(kind, title, change, signal) {
  const row = element('div');
  row.className = 'art-row';
  const preview = element('span');
  preview.id = `${kind}Preview`;
  preview.setAttribute('role', 'img');
  if (kind === 'avatar') {
    preview.className = 'vcp-ui-scope';
    const icon = element('span', 'person');
    icon.className = 'vcp-ui-icon';
    icon.ariaHidden = 'true';
    preview.append(icon);
  }
  row.append(preview, element('span', title));
  function action(op, label) {
    const button = element('button', label);
    button.type = 'button';
    button.id = op + (kind === 'avatar' ? 'Avatar' : 'Cover');
    button.ariaLabel = label + title;
    button.addEventListener('click', () => change(kind, op), { signal });
    row.append(button);
    return button;
  }
  const pick = action('pick', '更换');
  const reset = action('reset', '还原');
  const status = element('p');
  status.setAttribute('role', 'status');
  row.append(status);
  return { row, update({ url, busy, error }) {
    paint(preview, kind, url);
    preview.ariaLabel = (url ? '自定义' : '默认') + title + '预览';
    pick.disabled = !!busy;
    reset.disabled = !!busy || (!url && !error);
    row.setAttribute('aria-busy', String(!!busy));
    status.textContent = busy ? '' : error || '';
  } };
}

function paint(node, kind, url) {
  const name = `--agent-${kind}`;
  if (url) node.style.setProperty(name, `url("${url}")`);
  else node.style.removeProperty(name);
  node.classList.toggle(`has-agent-${kind}`, !!url);
}

export function bindAgentArt(signal) {
  const section = get('agentArt');
  section.hidden = true;
  const api = window.foldArt;

  const agents = new Map();
  const targets = { avatar: get('chatMessages'), cover: get('inspectorHome') };
  let current;
  const change = (kind, op) => {
    if (current && !current[kind].busy) void request(current, kind, op);
  };
  const rows = {
    avatar: artRow('avatar', '头像', change, signal),
    cover: artRow('cover', '右栏封面', change, signal)
  };
  section.replaceChildren(element('h3', '当前助手图像 · 仅本机'), rows.avatar.row, rows.cover.row);

  function render(kind) {
    const slot = current?.[kind] ?? {};
    paint(targets[kind], kind, slot.url);
    rows[kind].update(slot);
  }

  async function request(agent, kind, op) {
    const slot = agent[kind];
    slot.busy = true;
    if (agent === current) render(kind);
    const stale = () => signal.aborted || slot !== agent[kind];
    try {
      // A returning assistant must not read the cover ahead of its open file picker.
      if (kind === 'cover' && agent.coverWrite) {
        await agent.coverWrite;
        if (stale()) return;
      }
      const pending = api.image(agent.id, kind, op);
      if (kind === 'cover' && op !== 'read') agent.coverWrite = pending.catch(() => {});
      const result = await pending;
      if (stale() || result === null) return;
      if (result.error) {
        slot.error = op === 'pick' ? '无法载入，请选择 4 MiB 以内的 PNG 或 JPEG。' : '无法访问本机图像，请重试。';
        return;
      }
      const url = result.bytes ? URL.createObjectURL(new Blob([result.bytes], { type: 'image/png' })) : null;
      if (slot.url) URL.revokeObjectURL(slot.url);
      slot.url = url;
      slot.error = '';
      if (kind === 'avatar') paint(agent.button, kind, url);
    } catch {
      slot.error = '无法更新本机图像，请重试。';
    } finally {
      if (kind === 'cover' && op !== 'read') agent.coverWrite = null;
      slot.busy = false;
      if (!stale() && current === agent) render(kind);
    }
  }

  function register(id, button) {
    if (signal.aborted) return;
    const existing = agents.get(id);
    if (existing) {
      paint(existing.button, 'avatar', null);
      existing.button = button;
      paint(button, 'avatar', existing.avatar.url);
      return;
    }
    const agent = { id, button, avatar: {} };
    agents.set(id, agent);
    void request(agent, 'avatar', 'read');
  }

  function select(id) {
    const next = agents.get(id);
    if (next === current) return;
    if (current) {
      if (current.cover.url) URL.revokeObjectURL(current.cover.url);
      current.cover = null; // Invalidate even when switching A → B → A.
    }
    current = next;
    section.hidden = !current;
    render('avatar');
    if (current) {
      current.cover = {};
      void request(current, 'cover', 'read');
    } else render('cover');
  }

  function remove(id) {
    const entry = agents.get(id);
    if (!entry) return;
    if (current === entry) select(null);
    paint(entry.button, 'avatar', null);
    if (entry.avatar.url) URL.revokeObjectURL(entry.avatar.url);
    if (entry.cover?.url) URL.revokeObjectURL(entry.cover.url);
    agents.delete(id);
  }

  signal.addEventListener('abort', () => {
    select(null);
    for (const { button, avatar } of agents.values()) {
      paint(button, 'avatar', null);
      if (avatar.url) URL.revokeObjectURL(avatar.url);
    }
    agents.clear();
    section.replaceChildren();
  }, { once: true });
  return { register, select, remove };
}
