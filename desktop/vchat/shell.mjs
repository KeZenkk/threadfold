// VCPChat list/theme wiring adapted for Threadfold; see SOURCES.md.
import { registeredFold } from './registered.mjs';
import { mountGlass } from './glass.mjs';
import { mountMotion } from './motion.mjs';
import { createSend } from './composer/send.mjs';
import { mountMessages } from './render/index.mjs';

const get = id => document.getElementById(id);

function listButton(list, kind, name) {
  const li = document.createElement('li');
  li.className = kind + '-item';
  const button = document.createElement('button');
  button.type = 'button';
  const label = document.createElement('span');
  label.textContent = name;
  button.title = name;
  button.append(label);
  li.append(button);
  list.append(li);
  return button;
}

/** The directory owner supplies opaque scopes. No file names, history or IPC in the sidebar. */
export function mountShell({ agents, topics, registry }) {
  const events = new AbortController();
  const { signal } = events;
  const input = get('messageInput');
  const submit = get('sendMessageBtn');
  const stop = get('stop');
  const retry = get('retry');
  const status = get('status');
  const log = get('chatMessages');
  const messages = mountMessages(log);
  const motion = mountMotion(signal);
  const releaseGlass = mountGlass(document.querySelector('.chat-input-card'));
  const agentList = get('agentList');
  const topicList = get('topicList');
  const sidebar = get('sidebar');
  const toggle = get('toggleSidebarModeBtn');
  const compact = matchMedia('(max-width:760px)');
  const theme = get('themeToggle');

  function show({ text, canSend, phase, status: label }) {
    if (input.value !== text) input.value = text;
    if (submit.disabled === canSend) submit.disabled = !canSend;
    if (status.textContent !== label) status.textContent = label;
    if (status.dataset.phase !== phase) {
      status.dataset.phase = phase;
      stop.hidden = phase !== 'running';
      retry.hidden = phase !== 'unsaved';
      submit.hidden = !stop.hidden || !retry.hidden;
    }
  }
  // SEND publishes loading before the first snapshot. Never animate a page restore or a token.
  const fold = registry ? registeredFold(window.fold, registry, topics) : window.fold;
  const sender = createSend(fold, show, rows => {
    const append = rows.length > log.childElementCount && status.dataset.phase !== 'loading';
    messages.update(rows);
    if (append) motion.append(log.lastElementChild);
  });
  input.addEventListener('input', () => sender.edit(input.value), { signal });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      if (!event.repeat) sender.send();
    }
  }, { signal });
  submit.addEventListener('click', sender.send, { signal });
  stop.addEventListener('click', sender.stop, { signal });
  retry.addEventListener('click', sender.retry, { signal });
  theme.addEventListener('click', () => motion.theme(() => {
    const light = document.body.classList.toggle('light-theme');
    document.body.classList.toggle('dark-theme', !light);
    theme.setAttribute('aria-pressed', String(light));
    theme.title = light ? '切换到深色主题' : '切换到浅色主题';
  }), { signal });

  function expand(open) {
    if (!open) motion.hideSidebar();
    sidebar.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  }
  expand(!compact.matches);
  compact.addEventListener('change', () => expand(!compact.matches), { signal });
  toggle.addEventListener('click', () => {
    expand(sidebar.hidden);
    if (!sidebar.hidden) agentList.querySelector('[aria-current]')?.focus();
  }, { signal });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && compact.matches && !sidebar.hidden) {
      expand(false);
      toggle.focus();
    }
  }, { signal });
  get('nextUiMainPanel').addEventListener('pointerdown', event => {
    if (compact.matches && !sidebar.hidden && !toggle.contains(event.target)) expand(false);
  }, { signal });

  let activeAgent, activeTopic;
  const buttons = new Map();
  let current, currentTopic;
  const byAgent = Map.groupBy(topics, topic => topic.agentId);
  const selected = new Map();
  function chooseTopic(button, topic) {
    motion.topic(activeTopic, button);
    activeTopic?.removeAttribute('aria-current');
    activeTopic = button;
    currentTopic = topic;
    button.setAttribute('aria-current', 'true');
    get('topicName').textContent = topic.name;
    selected.set(topic.agentId, topic.scope);
    sender.select(topic.scope);
  }
  function chooseAgent(button, agent) {
    if (button === activeAgent) return;
    motion.agent(activeAgent, button);
    activeAgent?.removeAttribute('aria-current');
    activeAgent = button;
    current = agent;
    button.setAttribute('aria-current', 'true');
    get('currentChatAgentName').textContent = agent.name;
    topicList.replaceChildren();
    const group = byAgent.get(agent.id);
    const previous = selected.get(agent.id) ?? group[0].scope;
    for (const topic of group) {
      const item = listButton(topicList, 'topic', topic.name);
      item.onclick = () => {
        chooseTopic(item, topic);
        if (compact.matches) { expand(false); input.focus(); }
      };
      if (topic.scope === previous) chooseTopic(item, topic);
    }
  }
  input.disabled = true;
  function addAgent(agent) {
    const button = listButton(agentList, 'agent', agent.name);
    buttons.set(agent.id, button);
    button.disabled = !byAgent.has(agent.id);
    button.onclick = () => chooseAgent(button, agent);
    if (!activeAgent && !button.disabled) {
      input.disabled = false;
      chooseAgent(button, agent);
    }
  }
  agents.forEach(addAgent);
  if (!activeAgent) status.textContent = '暂无可用话题';
  if (registry) {
    const dialog = get('directoryDialog');
    const owner = get('directoryOwner');
    const field = dialog.querySelector('input');
    const error = dialog.querySelector('p');
    const form = dialog.querySelector('form');
    let preferred, action, busy = false;
    function refresh() {
      get('newTopic').disabled = get('editAgent').disabled = !agents.length;
      get('editTopic').disabled = !currentTopic;
    }
    get('directoryActions').hidden = false;
    refresh();
    for (const button of get('directoryActions').querySelectorAll('button')) {
      button.onclick = () => {
        action = button.id;
        get('directoryTitle').textContent = button.textContent;
        owner.hidden = action === 'newAgent' || action === 'editTopic';
        owner.replaceChildren(...agents.map(a => new Option(a.name, a.id)));
        owner.value = preferred ?? current?.id ?? agents[0]?.id ?? '';
        owner.onchange = () => { field.value = action === 'editAgent' ? agents.find(a => a.id === owner.value).name : ''; };
        owner.onchange();
        if (action === 'editTopic') field.value = currentTopic.name;
        error.textContent = '';
        dialog.showModal();
        field.select();
      };
    }
    dialog.oncancel = e => { if (busy) e.preventDefault(); };
    form.querySelector('[type=button]').onclick = () => { if (!busy) dialog.close(); };
    form.onsubmit = async e => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      const name = field.value.trim();
      const agent = agents.find(a => a.id === owner.value);
      try {
        const row = await ({
          newAgent: () => registry.createAgent(name),
          newTopic: () => registry.createTopic(agent.id, name),
          editAgent: () => registry.renameAgent(agent.id, name),
          editTopic: () => registry.renameTopic(current.id, currentTopic.id, name),
        })[action]();
        if (signal.aborted) return;
        if (!row?.id) throw new Error();
        if (action === 'newAgent') {
          agents.push(row);
          addAgent(row);
          preferred = row.id;
          if (!current) status.textContent = '请新增话题';
        } else if (action === 'newTopic') {
          topics.push(row);
          if (!byAgent.has(agent.id)) byAgent.set(agent.id, []);
          byAgent.get(agent.id).push(row);
          selected.set(agent.id, row.scope);
          const button = buttons.get(agent.id);
          button.disabled = input.disabled = false;
          if (button === activeAgent) activeAgent = null;
          chooseAgent(button, agent);
          preferred = undefined;
        } else {
          const editing = action === 'editTopic';
          const target = editing ? currentTopic : agent;
          const button = editing ? activeTopic : buttons.get(agent.id);
          button.title = button.firstElementChild.textContent = target.name = row.name;
          if (editing || current === agent) get(editing ? 'topicName' : 'currentChatAgentName').textContent = row.name;
        }
        refresh();
        dialog.close();
      } catch { error.textContent = '保存失败，请检查名称或重试'; }
      finally { busy = false; }
    };
  }

  function dispose() {
    events.abort();
    sender.dispose();
    releaseGlass();
    messages.dispose();
    agentList.replaceChildren();
    topicList.replaceChildren();
  }
  window.addEventListener('pagehide', dispose, { once:true, signal });
  return dispose;
}

async function bootDirectory(registry) {
  get('messageInput').disabled = true;
  get('sendMessageBtn').disabled = true;
  try {
    const agents = await registry.listAgents();
    if (!Array.isArray(agents)) throw new Error('Directory unavailable');
    const groups = await Promise.all(agents.map(a => registry.listTopics(a.id)));
    if (!groups.every(Array.isArray)) throw new Error('Topics unavailable');
    mountShell({ agents, topics: groups.flat(), registry });
  } catch {
    get('status').textContent = '无法加载本地目录，请重新打开窗口';
  }
}

if (globalThis.foldRegistry?.enabled) void bootDirectory(globalThis.foldRegistry);
