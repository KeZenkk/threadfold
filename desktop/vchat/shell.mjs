// VCPChat list/theme wiring adapted for Threadfold; see SOURCES.md.
import { registeredFold } from './registered.mjs';
import { mountEditor } from './sidebar/editor.mjs';
import { mountPreview } from './workspace/preview.mjs';
import { bindNavigation } from './navigation.mjs';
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
  label.className = kind === 'agent' ? 'agent-name' : 'topic-name';
  const avatar = document.createElement('span');
  avatar.className = 'avatar vcp-ui-icon';
  avatar.ariaHidden = 'true';
  avatar.textContent = kind === 'agent' ? 'person' : 'chat';
  button.append(avatar, label);
  li.append(button);
  list.append(li);
  return button;
}

/** The directory owner supplies opaque scopes. No file names, history or IPC in the sidebar. */
export function mountShell({ agents, topics }, directory) {
  const events = new AbortController();
  const { signal } = events;
  const preview = window.foldPreview && mountPreview(window.foldPreview, signal);
  get('previewTools').hidden = !preview;
  const input = get('messageInput');
  const submit = get('sendMessageBtn');
  const stop = get('stop');
  const retry = get('retry');
  const status = get('status');
  const log = get('chatMessages');
  const messages = mountMessages(log, log.parentElement);
  bindNavigation(signal);
  const agentList = get('agentList');
  const topicList = get('topicList');
  const sidebar = get('sidebar');
  const toggle = get('toggleSidebarModeBtn');
  const compact = matchMedia('(max-width:768px)');
  const resizeInput = () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight + 2, 180) + 'px';
  };
  input.addEventListener('input', resizeInput, { signal });

  function show({ text, canSend, phase, status: label }) {
    if (input.value !== text) { input.value = text; resizeInput(); }
    if (submit.disabled === canSend) submit.disabled = !canSend;
    if (status.textContent !== label) status.textContent = label;
    if (status.dataset.phase !== phase) {
      status.dataset.phase = phase;
      stop.hidden = phase !== 'running';
      retry.hidden = phase !== 'unsaved';
      submit.hidden = !stop.hidden || !retry.hidden;
    }
  }
  const fold = directory ? registeredFold(window.fold, directory, topics) : window.fold;
  const sender = createSend(fold, show, messages.update);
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
  function expand(open) {
    sidebar.hidden = !open;
    sidebar.classList.toggle('open', open);
    document.body.classList.toggle('sidebar-overlay', !open || compact.matches);
    toggle.setAttribute('aria-expanded', String(open));
  }
  expand(!compact.matches);
  compact.addEventListener('change', () => expand(!compact.matches), { signal });
  toggle.addEventListener('click', () => {
    expand(sidebar.hidden);
    if (!sidebar.hidden) sidebar.querySelector('.sidebar-tab-button.active')?.focus();
  }, { signal });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229 && !event.defaultPrevented &&
        !get('directoryEditor').open && compact.matches && !sidebar.hidden) {
      expand(false);
      toggle.focus();
    }
  }, { signal });
  get('nextUiMainPanel').addEventListener('pointerdown', event => {
    if (compact.matches && !sidebar.hidden && !toggle.contains(event.target)) expand(false);
  }, { signal });

  let activeAgent, activeTopic, agent, topic;
  const firstStep = get('firstStep');
  const firstAction = get('firstStepAction');
  firstAction.addEventListener('click', () => get(agent ? 'createTopic' : 'createAgent').click(), { signal });
  const byAgent = Map.groupBy(topics.map(t => ({ ...t })), t => t.agentId);
  const selected = new Map();
  function chooseTopic(button, item) {
    activeTopic?.parentElement.classList.remove('active');
    button.parentElement.classList.add('active');
    activeTopic?.removeAttribute('aria-current');
    activeTopic = button;
    topic = item;
    firstStep.hidden = true;
    button.setAttribute('aria-current', 'true');
    get('topicName').textContent = item.name;
    get('renameTopic').disabled = !directory;
    input.disabled = false;
    selected.set(item.agentId, item.scope);
    preview?.(item.scope);
    sender.select(item.scope);
  }
  function addTopic(item) {
    const button = listButton(topicList, 'topic', item.name);
    button.onclick = () => {
      chooseTopic(button, item);
      if (compact.matches) { expand(false); input.focus(); }
    };
    return button;
  }
  function chooseAgent(button, item) {
    if (button === activeAgent) return;
    activeAgent?.parentElement.classList.remove('active');
    button.parentElement.classList.add('active');
    activeAgent?.removeAttribute('aria-current');
    activeAgent = button;
    agent = item;
    button.setAttribute('aria-current', 'true');
    get('currentChatAgentName').textContent = item.name;
    get('renameAgent').disabled = get('createTopic').disabled = get('quickNewTopicBtn').disabled = !directory;
    topicList.replaceChildren();
    activeTopic = topic = null;
    const group = byAgent.get(item.id);
    if (!group.length) {
      get('renameTopic').disabled = input.disabled = true;
      get('topicName').textContent = '尚无话题';
      get('firstStepTitle').textContent = '聊点什么？';
      get('firstStepHint').textContent = '给第一个话题取个名字，消息会保存在本机。';
      firstAction.textContent = '新建话题';
      firstStep.hidden = !directory;
      preview?.(null);
      sender.select(null);
      return;
    }
    const previous = selected.get(item.id) ?? group[0].scope;
    for (const entry of group) {
      const node = addTopic(entry);
      if (entry.scope === previous) chooseTopic(node, entry);
    }
  }
  function addAgent(item) {
    if (!byAgent.has(item.id)) byAgent.set(item.id, []);
    const button = listButton(agentList, 'agent', item.name);
    button.onclick = () => chooseAgent(button, item);
    return button;
  }
  function apply(record) {
    const item = { ...record };
    const isTopic = !!item.agentId;
    const current = isTopic ? topic : agent;
    if (item.id === current?.id) {
      const node = isTopic ? activeTopic : activeAgent;
      current.name = item.name;
      node.title = node.lastElementChild.textContent = item.name;
      get(isTopic ? 'topicName' : 'currentChatAgentName').textContent = item.name;
    } else if (isTopic) {
      topics.push(item);
      byAgent.get(item.agentId).push(item);
      chooseTopic(addTopic(item), item);
      if (compact.matches) expand(false);
      input.focus();
    } else {
      chooseAgent(addAgent(item), item);
      if (compact.matches) expand(false);
      firstAction.focus();
    }
    (isTopic ? activeTopic : activeAgent).scrollIntoView({ block: 'nearest' });
  }
  input.disabled = true;
  for (const record of agents) {
    const item = { ...record };
    const button = addAgent(item);
    if (!activeAgent) chooseAgent(button, item);
  }
  if (!activeAgent) {
    status.textContent = '请先新建助手';
    firstStep.hidden = !directory;
  }
  if (directory) {
    get('createAgent').disabled = false;
    mountEditor(directory, () => ({ agent, topic }), apply, signal);
  }

  function dispose() {
    events.abort();
    sender.dispose();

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
    mountShell({ agents, topics: groups.flat() }, registry);
  } catch {
    get('status').textContent = '无法加载本地目录，请重新打开窗口';
  }
}

if (globalThis.foldRegistry?.enabled) void bootDirectory(globalThis.foldRegistry);
