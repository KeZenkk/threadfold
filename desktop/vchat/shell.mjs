// VCPChat list/theme wiring adapted for Threadfold; see SOURCES.md.
import { registeredFold } from './registered.mjs';
import { mountEditor } from './sidebar/editor.mjs';
import { mountPreview } from './workspace/preview.mjs';
import { bindNavigation, bindTurns } from './navigation.mjs';
import { bindPreferences } from './preferences.mjs';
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
  const picker = get('modelPicker');
  const log = get('chatMessages');
  const messages = mountMessages(log, log.parentElement);
  bindNavigation(signal);
  const selectScene = bindPreferences(signal);
  const motion = mountMotion(signal);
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

  function show({ scope, text, canSend, phase, status: label, attention }) {
    if (input.value !== text) { input.value = text; resizeInput(); }
    if (submit.disabled === canSend) submit.disabled = !canSend;
    if (status.textContent !== label) {
      status.textContent = label;
      status.classList.toggle('attention', attention);
    }
    if (status.dataset.phase !== phase) {
      if (phase === 'loading' || log.childElementCount) motion.leavePages(phase === 'loading');
      else if (phase === 'idle' && scope && status.dataset.phase === 'loading') motion.gather();
      status.dataset.phase = phase;
      if (phase !== 'idle') picker.hidePopover();
      stop.hidden = phase !== 'running';
      retry.hidden = phase !== 'unsaved';
      submit.hidden = !stop.hidden || !retry.hidden;
    }
  }
  const fold = directory ? registeredFold(window.fold, directory, topics) : window.fold;
  const updateTurns = bindTurns(signal);
  const sender = createSend(fold, show, rows => {
    messages.update(rows);
    updateTurns(rows);
  });
  input.addEventListener('input', () => sender.edit(input.value), { signal });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 &&
        (get('sendKey').value !== 'modifier' || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!event.repeat) sender.send();
    }
  }, { signal });
  submit.addEventListener('click', sender.send, { signal });
  stop.addEventListener('click', sender.stop, { signal });
  retry.addEventListener('click', sender.retry, { signal });
  function expand(open) {
    if (!open) motion.hideSidebar();
    sidebar.hidden = !open;
    document.body.classList.toggle('sidebar-overlay', !open || compact.matches);
    toggle.setAttribute('aria-expanded', String(open));
  }
  expand(!compact.matches);
  compact.addEventListener('change', () => expand(!compact.matches), { signal });
  toggle.addEventListener('click', () => {
    expand(sidebar.hidden);
    if (!sidebar.hidden) get('railQuery').focus();
  }, { signal });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229 && !event.defaultPrevented &&
        compact.matches && !sidebar.hidden && !document.querySelector('dialog:modal')) {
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
  firstAction.addEventListener('click', () => get('createAgent').click(), { signal });
  const modes = new Map();
  const modeButton = get('runMode');
  const preferences = get('preferences');
  const createForModel = get('createForModel');
  const onlineChoice = get('onlineChoice');
  const offlineChoice = get('offlineChoice');
  let configureNew = false;
  function showModel() {
    const { modelId, online, usage } = modes.get(topic?.scope) ?? {};
    const label = online ? modelId : offlineChoice.textContent;
    picker.hidePopover();
    onlineChoice.hidden = !modelId;
    onlineChoice.textContent = modelId ?? '';
    onlineChoice.ariaPressed = String(!!online);
    offlineChoice.ariaPressed = String(!online);
    get('modelHint').hidden = !!modelId;
    modeButton.firstElementChild.textContent = label;
    modeButton.title = `选择模型 · ${label}`;
    modeButton.ariaLabel = modeButton.title;
    createForModel.hidden = !!topic;
    createForModel.disabled = !agent;
    get('modelPanel').hidden = !topic;
    modeButton.disabled = !topic;
    get('modelDetail').textContent = online ? modelId : '本地离线回声';
    get('usageRow').hidden = !online;
    get('usageText').textContent = usage ? `输入 ${usage.input ?? '—'} · 输出 ${usage.output ?? '—'} Token\n缓存读 ${usage.cacheRead ?? '—'} · 写 ${usage.cacheWrite ?? '—'}` : '暂无用量';
  }
  if (directory && window.foldModel) {
    const unsubscribe = window.foldModel.subscribe(({ scope, modelId, online, usage }) => {
      if (modelId) modes.set(scope, { modelId, online, usage });
      else modes.delete(scope);
      if (topic?.scope === scope) showModel();
    });
    signal.addEventListener('abort', unsubscribe, { once: true });
    async function applyMode(request) {
      const chosen = topic;
      const result = await request;
      if (result.error && topic === chosen) {
        status.textContent = result.error;
        status.classList.add('attention');
      }
    }
    preferences.addEventListener('toggle', async () => {
      if (!preferences.open || !topic) return;
      const panel = get('modelPanel');
      panel.textContent = '';
      const result = await window.foldModel.configure(topic.scope);
      panel.textContent = result.error ?? '';
    }, { signal });
    createForModel.addEventListener('click', () => {
      preferences.close();
      configureNew = true;
      get('directoryEditor').addEventListener('close', () => { configureNew = false; }, { once: true, signal });
      get('createTopic').click();
    }, { signal });
    picker.addEventListener('click', event => {
      const choice = event.target.closest('button');
      if (!choice) return;
      picker.hidePopover();
      modeButton.focus({ preventScroll: true });
      if (choice.ariaPressed === 'true') return;
      return applyMode(window.foldModel.select(topic.scope, choice === onlineChoice));
    }, { signal });
  }
  const byAgent = Map.groupBy(topics.map(t => ({ ...t })), t => t.agentId);
  const selected = new Map();
  function markTopic(button, item) {
    motion.topic(activeTopic, button);
    activeTopic?.parentElement.classList.remove('active');
    button.parentElement.classList.add('active');
    activeTopic?.removeAttribute('aria-current');
    activeTopic = button;
    topic = item;
    showModel();
    button.setAttribute('aria-current', 'true');
    get('topicName').textContent = item.name;
    get('renameTopic').disabled = !directory;
    input.disabled = false;
    selected.set(item.agentId, item.scope);
    preview?.(item.scope);
  }
  function chooseTopic(button, item) {
    markTopic(button, item);
    return sender.select(item.scope, agent);
  }
  function registerTopic(item) {
    topics.push(item);
    byAgent.get(item.agentId).push(item);
    if (agent.id === item.agentId) return addTopic(item);
  }
  async function createFirst(owner) {
    const result = await directory.createTopic(owner.id, '新对话');
    if (result.error) throw new Error(result.error);
    if (!signal.aborted) {
      const item = { ...result };
      const button = registerTopic(item);
      if (button && !topic) markTopic(button, item);
    }
    return result.scope;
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
    motion.agent(activeAgent, button);
    activeAgent?.parentElement.classList.remove('active');
    button.parentElement.classList.add('active');
    activeAgent?.removeAttribute('aria-current');
    activeAgent = button;
    agent = item;
    selectScene(item.id, button.dataset.order);
    button.setAttribute('aria-current', 'true');
    get('currentChatAgentName').textContent = item.name;
    get('renameAgent').disabled = get('createTopic').disabled = get('quickNewTopicBtn').disabled = !directory;
    firstStep.hidden = true;
    topicList.replaceChildren();
    activeTopic = topic = null;
    const group = byAgent.get(item.id);
    if (!group.length) {
      showModel();
      get('renameTopic').disabled = true;
      input.disabled = !directory;
      get('topicName').textContent = '新对话';
      preview?.(null);
      if (directory) {
        sender.compose(item, createFirst);
        motion.gather();
      } else sender.select(null);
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
    button.dataset.order = agentList.childElementCount;
    button.onclick = () => {
      chooseAgent(button, item);
      if (!topic) {
        if (compact.matches) expand(false);
        input.focus();
      }
    };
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
      const opened = chooseTopic(registerTopic(item), item);
      if (configureNew) opened.then(() => {
        if (topic === item && !signal.aborted) get('nextUiAccountSettingsBtn').click();
      });
      if (compact.matches) expand(false);
      input.focus();
    } else {
      chooseAgent(addAgent(item), item);
      if (compact.matches) expand(false);
      input.focus();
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
