// VCPChat list/theme wiring adapted for Threadfold; see SOURCES.md.
import { registeredFold, topicTitle } from './registered.mjs';
import { mountEditor } from './sidebar/editor.mjs';
import { mountPreview } from './workspace/preview.mjs';
import { bindNavigation, bindTurns } from './navigation.mjs';
import { bindPreferences } from './preferences.mjs';
import { bindAgentArt } from './agent-art.mjs';
import { bindModelPicker } from './model-picker.mjs';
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
  const art = bindAgentArt(signal);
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

  function show({ text, canSend, phase, status: label, attention }) {
    if (input.value !== text) { input.value = text; resizeInput(); }
    if (submit.disabled === canSend) submit.disabled = !canSend;
    if (status.textContent !== label) {
      status.textContent = label;
      status.classList.toggle('attention', attention);
    }
    if (status.dataset.phase !== phase) {
      if (phase !== 'idle') motion.clearGlint();
      status.dataset.phase = phase;
      if (phase !== 'idle') picker.hidePopover();
      stop.hidden = phase !== 'running';
      retry.hidden = phase !== 'unsaved';
      submit.hidden = !stop.hidden || !retry.hidden;
    }
  }
  const fold = registeredFold(window.fold, directory, topics);
  fold.subscribe = fn => {
    // 与 VCPChat streamManager 的帧唤醒一致。主进程在 snapshot 前保持话题脏位，
    // 推迟读取而不是排队每份完整正文。隐藏窗口没有稳定的动画帧，直接排空。
    const pending = new Map();
    let frame;
    function flush() {
      cancelAnimationFrame(frame);
      frame = undefined;
      for (const event of pending.values()) fn(event);
      pending.clear();
    }
    const unsubscribe = window.fold.subscribe(event => {
      if (event.type !== 'text' || document.hidden) return fn(event);
      pending.set(event.scope, event);
      frame ??= requestAnimationFrame(flush);
    });
    document.addEventListener('visibilitychange', flush, { signal });
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
      pending.clear();
    };
  };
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
  const { selectAgent, openModel } = bindPreferences(signal, preset =>
    window.foldModel.configure(topic?.scope ?? { agentId: agent.id }, preset));
  let catalog = [];
  const updatePicker = bindModelPicker(signal, async choice => {
    const chosen = topic;
    const result = await window.foldModel.select(chosen.scope, choice);
    if (result.error && topic === chosen) {
      status.textContent = result.error;
      status.classList.add('attention');
    }
  }, openModel);
  function showModel() {
    const state = modes.get(topic?.scope) ?? {};
    const { modelId, online, usage } = state;
    updatePicker(state, catalog);
    modeButton.disabled = !topic && !catalog.length;
    get('modelDetail').textContent = online ? modelId : '本地离线回声';
    get('usageRow').hidden = !online;
    const hops = usage?.requests ? `\n请求 ${usage.requests} · 读取 ${usage.reads}` : '';
    get('usageText').textContent = usage ? `输入 ${usage.input ?? '—'} · 输出 ${usage.output ?? '—'} Token\n缓存读 ${usage.cacheRead ?? '—'} · 写 ${usage.cacheWrite ?? '—'}${hops}` : '暂无用量';
  }
  if (window.foldModel) {
    let latest;
    async function refreshCatalog() {
      const request = latest = window.foldModel.catalog();
      const result = await request;
      if (signal.aborted || latest !== request || !result.providers) return;
      catalog = result.providers;
      if (agent) showModel();
    }
    refreshCatalog();
    const unsubscribe = window.foldModel.subscribe(({ scope, created, renamed, titleError, ...state }) => {
      if (titleError) {
        if (topic?.scope === scope) status.textContent = '标题未保存，可手动改名。';
        return;
      }
      if (renamed) {
        const group = byAgent.get(renamed.agentId);
        const index = group.findIndex(row => row.id === renamed.id);
        group[index].name = renamed.name;
        if (agent.id === renamed.agentId) {
          const node = topicList.children[index].firstElementChild;
          node.title = node.lastElementChild.textContent = renamed.name;
          if (topic?.scope === renamed.scope) get('topicName').textContent = renamed.name;
        }
        return;
      }
      if (created) {
        if (registerTopic(created)) sender.select(created.scope, agent);
        return;
      }
      if (state.modelId) modes.set(scope, state);
      else modes.delete(scope);
      if (topic?.scope === scope) showModel();
    });
    signal.addEventListener('abort', unsubscribe, { once: true });
    get('preferences').addEventListener('close', refreshCatalog, { signal });
  }
  const byAgent = Map.groupBy(topics.map(t => ({ ...t })), t => t.agentId);
  const selected = new Map();
  function markTopic(button, item) {
    motion.topic(activeTopic, button);
    activeTopic?.parentElement.classList.remove('active');
    button.parentElement.classList.add('active');
    activeTopic?.removeAttribute('aria-current');
    activeTopic = button;
    topic = item.scope ? item : null;
    showModel();
    button.setAttribute('aria-current', 'true');
    get('topicName').textContent = item.name;
    get('renameTopic').disabled = !topic;
    input.disabled = false;
    selected.set(item.agentId, item.scope);
    preview?.(item.scope);
  }
  function chooseTopic(button, item) {
    markTopic(button, item);
    if (item.scope) return sender.select(item.scope);
    sender.compose(agent, createFirst);
  }
  function registerTopic(record) {
    const group = byAgent.get(record.agentId);
    // Only the last row can be an unregistered draft. Keep its object and button.
    const draft = group.at(-1)?.scope === null ? group.at(-1) : null;
    const item = Object.assign(draft ?? {}, record);
    if (!draft) group.push(item);
    topics.push(item);
    if (selected.get(item.agentId) === null) selected.set(item.agentId, item.scope);
    if (agent.id !== item.agentId) return false;
    const button = draft ? topicList.lastElementChild.firstElementChild : addTopic(item);
    if (draft) button.title = button.lastElementChild.textContent = item.name;
    if (topic) return false;
    markTopic(button, item);
    return true;
  }
  async function createFirst(owner, text) {
    const result = await directory.createTopic(owner.id, topicTitle(text));
    if (result.error) throw new Error(result.error);
    if (!signal.aborted) registerTopic(result);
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
  get('createTopic').addEventListener('click', () => {
    const group = byAgent.get(agent.id);
    if (group.at(-1)?.scope !== null) {
      const draft = { agentId: agent.id, scope: null, name: '新话题' };
      group.push(draft);
      addTopic(draft);
    }
    const button = topicList.lastElementChild.firstElementChild;
    if (button !== activeTopic) chooseTopic(button, group.at(-1));
    button.scrollIntoView({ block: 'nearest' });
    if (compact.matches) expand(false);
    input.focus();
  }, { signal });
  function chooseAgent(button, item) {
    if (button === activeAgent) return;
    motion.agent(activeAgent, button);
    activeAgent?.parentElement.classList.remove('active');
    button.parentElement.classList.add('active');
    activeAgent?.removeAttribute('aria-current');
    activeAgent = button;
    agent = item;
    selectAgent(item.id, button.dataset.order);
    art.select(item.id);
    button.setAttribute('aria-current', 'true');
    get('currentChatAgentName').textContent = item.name;
    get('renameAgent').disabled = get('createTopic').disabled = get('quickNewTopicBtn').disabled = false;
    firstStep.hidden = true;
    topicList.replaceChildren();
    activeTopic = topic = null;
    const group = byAgent.get(item.id);
    const previous = selected.has(item.id) ? selected.get(item.id) : group[0]?.scope;
    if (!group.length) {
      showModel();
      get('renameTopic').disabled = true;
      input.disabled = false;
      get('topicName').textContent = '新对话';
      preview?.(null);
      sender.compose(agent, createFirst);
    }
    for (const entry of group) {
      const node = addTopic(entry);
      if (entry.scope === previous) chooseTopic(node, entry);
    }
  }
  function addAgent(item) {
    if (!byAgent.has(item.id)) byAgent.set(item.id, []);
    const button = listButton(agentList, 'agent', item.name);
    button.dataset.order = agentList.childElementCount;
    art.register(item.id, button);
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
    firstStep.hidden = false;
  }
  get('createAgent').disabled = false;
  mountEditor(directory, () => ({ agent, topic }), apply, signal);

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

void bootDirectory(globalThis.foldRegistry);
