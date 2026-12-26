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
  // The directory is a mount-time snapshot. Keep the original order and topic objects.
  const byAgent = Map.groupBy(topics, topic => topic.agentId);
  const selected = new Map();
  function chooseTopic(button, topic) {
    motion.topic(activeTopic, button);
    activeTopic?.removeAttribute('aria-current');
    activeTopic = button;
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
  for (const agent of agents) {
    const button = listButton(agentList, 'agent', agent.name);
    button.disabled = !byAgent.has(agent.id);
    button.onclick = () => chooseAgent(button, agent);
    if (!activeAgent && !button.disabled) {
      input.disabled = false;
      chooseAgent(button, agent);
    }
  }
  if (!activeAgent) status.textContent = '暂无可用话题';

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
