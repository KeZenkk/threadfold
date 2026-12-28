// VCPChat list/theme wiring adapted for Threadfold; see SOURCES.md.
import { registeredFold, topicTitle } from './registered.mjs';
import { mountEditor } from './sidebar/editor.mjs';
import { mountPreview } from './workspace/preview.mjs';
import { bindNavigation, bindTurns } from './navigation.mjs';
import { bindPreferences } from './preferences.mjs';
import { bindAgentArt } from './agent-art.mjs';
import { bindModelPicker } from './model-picker.mjs';
import { mountMotion } from './motion.mjs';
import { images } from './attachments/images.mjs';
import { createSend } from './composer/send.mjs';
import { mountRenderer } from '../../fold/renderer.mjs';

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
export function mountShell({ agents, topics }, directory, presentation) {
  const events = new AbortController();
  const { signal } = events;
  let sender;
  const tray = images(get('attachmentPreviewArea'), items => sender?.setImages(items));
  const preview = window.foldPreview && mountPreview(window.foldPreview, signal, tray);
  get('previewTools').hidden = !preview;
  const input = get('messageInput');
  const submit = get('sendMessageBtn');
  const stop = get('stop');
  const retry = get('retry');
  const status = get('status');
  const picker = get('modelPicker');
  const log = get('chatMessages');
  const port = log.parentElement;
  const mainPanel = get('nextUiMainPanel');
  const jumpBottom = get('jumpBottom');
  const codeCopyBtn = get('codeCopyBtn');
  const msgActions = get('msgActions');
  const copyMsgBtn = get('copyMsgBtn');
  const resendMsgBtn = get('resendMsgBtn');
  const messages = mountRenderer({ root: log, signal, send: () => sender.send(), stop: () => sender.stop(), settings: {
    enableSmoothStreaming: !matchMedia('(prefers-reduced-motion: reduce)').matches,
    minChunkBufferSize: 1, smoothStreamIntervalMs: 0,
  } });
  let currentRows = [];
  let currentDraft = null;
  const rowAt = i => i < currentRows.length ? currentRows[i] : (i === currentRows.length ? currentDraft : undefined);
  let activePre = null;
  let activeMsgItem = null;
  let codeCopyTimer = 0;
  let msgCopyTimer = 0;

  async function writeClipboard(text, fallbackNode) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      if (fallbackNode?.isConnected) {
        const range = document.createRange();
        range.selectNodeContents(fallbackNode);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return false;
    }
  }

  function hideFloatingActions() {
    activePre = null;
    activeMsgItem = null;
    if (codeCopyBtn) codeCopyBtn.hidden = true;
    if (msgActions) msgActions.hidden = true;
  }

  function syncJumpBottom() {
    if (!jumpBottom) return;
    const gap = port.scrollHeight - port.clientHeight - port.scrollTop;
    const visible = (currentRows.length > 0 || !!currentDraft) && gap > 120;
    jumpBottom.hidden = !visible;
    if (visible) {
      jumpBottom.style.top = Math.max(56, port.offsetTop + port.clientHeight - 44) + 'px';
      jumpBottom.classList.toggle('is-streaming', status.dataset.phase === 'running');
    }
  }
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

  let switchingModel = false, draftReady = false;
  let pendingPaint, latestState;
  function show(state) {
    latestState = state;
    // A Fold commit may arrive before the interactive surface has replaced its
    // live draft. Don't announce readiness until this topic's DOM is current.
    const { text, images: draftImages = [], canSend: enabled, attention } = state;
    const waiting = pendingPaint && state.phase === 'idle';
    const phase = waiting ? 'rendering' : state.phase;
    const label = waiting ? '正在显示…' : state.status;
    let canSend = enabled && !waiting;
    draftReady = canSend;
    canSend = canSend && !switchingModel;
    if (input.value !== text) { input.value = text; resizeInput(); }
    void tray.set(draftImages).then(() => preview?.syncButtons?.());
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
      jumpBottom?.classList.toggle('is-streaming', phase === 'running');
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
  sender = createSend(fold, show, (rows, draft) => {
    const prevScope = currentRows[0]?.scope ?? currentDraft?.scope;
    const nextScope = rows[0]?.scope ?? draft?.scope;
    currentRows = rows;
    currentDraft = draft ?? null;
    if ((!rows.length && !draft) || nextScope !== prevScope) hideFloatingActions();
    const ready = pendingPaint = messages.update(rows, draft);
    ready.then(painted => {
      if (signal.aborted || pendingPaint !== ready) return;
      pendingPaint = null;
      if (!painted) return;
      if (latestState?.phase === 'idle') show(latestState);
      updateTurns(rows, draft);
      syncJumpBottom();
    }, () => {
      if (signal.aborted || pendingPaint !== ready) return;
      pendingPaint = null;
      status.dataset.phase = 'error';
      status.textContent = '消息显示失败，请重新打开话题';
    });
  }, { splitDraft: true });

  if (jumpBottom) {
    port.addEventListener('scroll', () => {
      syncJumpBottom();
      hideFloatingActions();
    }, { signal, passive: true });
    const jumpResize = new ResizeObserver(() => {
      if (!jumpBottom.hidden) syncJumpBottom();
    });
    jumpResize.observe(port);
    signal.addEventListener('abort', () => jumpResize.disconnect(), { once: true });
    jumpBottom.addEventListener('click', () => {
      const instant = matchMedia('(prefers-reduced-motion: reduce)').matches;
      port.scrollTo({ top: port.scrollHeight, behavior: instant ? 'instant' : 'smooth' });
    }, { signal });
  }

  function positionOverlays(target) {
    if (!mainPanel || !target || !(target instanceof Element)) return;
    if (codeCopyBtn?.contains(target) || msgActions?.contains(target)) return;
    const panelRect = mainPanel.getBoundingClientRect();
    const portRect = port.getBoundingClientRect();

    const pre = target.closest('#chatMessages pre:not([hidden])');
    if (codeCopyBtn) {
      if (pre) {
        const preRect = pre.getBoundingClientRect();
        if (preRect.bottom > portRect.top + 28 && preRect.top < portRect.bottom - 24 && preRect.width > 60) {
          if (activePre !== pre) {
            activePre = pre;
            clearTimeout(codeCopyTimer);
            codeCopyBtn.textContent = '复制代码';
          }
          codeCopyBtn.style.top = (Math.max(portRect.top + 6, preRect.top + 8) - panelRect.top) + 'px';
          codeCopyBtn.style.left = (Math.min(portRect.right - 10, preRect.right - 8) - panelRect.left) + 'px';
          codeCopyBtn.hidden = false;
        } else {
          codeCopyBtn.hidden = true;
        }
      } else {
        activePre = null;
        codeCopyBtn.hidden = true;
      }
    }

    const item = target.closest('#chatMessages > .message-item');
    if (msgActions && copyMsgBtn && resendMsgBtn) {
      if (!item) {
        activeMsgItem = null;
        msgActions.hidden = true;
        return;
      }
      const index = Array.prototype.indexOf.call(log.children, item);
      const row = rowAt(index);
      if (!row || row.state === 'running' || row.state === 'starting' || (!row.text && !row.images?.length)) {
        activeMsgItem = null;
        msgActions.hidden = true;
        return;
      }
      const anchor = item.querySelector('.md-content:not([hidden])') ?? item.querySelector('.message-attachments') ?? item;
      const anchorRect = anchor.getBoundingClientRect();
      if (anchorRect.bottom <= portRect.top + 16 || anchorRect.top >= portRect.bottom - 12) {
        msgActions.hidden = true;
        return;
      }
      if (activeMsgItem !== item) {
        activeMsgItem = item;
        clearTimeout(msgCopyTimer);
        copyMsgBtn.textContent = '复制';
      }
      copyMsgBtn.hidden = !row.text;
      const userRow = row.role === 'user' ? row : currentRows.find(r => r.runId === row.runId && r.role === 'user');
      const retryable = Boolean(userRow && (
        row.state === 'failed' || row.state === 'interrupted' || row.state === 'cancelled' ||
        userRow.state === 'failed' || userRow.state === 'interrupted' || userRow.state === 'cancelled'
      ));
      resendMsgBtn.hidden = !retryable;
      if (copyMsgBtn.hidden && resendMsgBtn.hidden) {
        msgActions.hidden = true;
        return;
      }
      const top = anchorRect.bottom + 30 <= portRect.bottom
        ? anchorRect.bottom + 4 - panelRect.top
        : Math.max(portRect.top + 4, anchorRect.top - 30) - panelRect.top;
      msgActions.dataset.align = row.role === 'user' ? 'end' : 'start';
      msgActions.style.top = top + 'px';
      msgActions.style.left = (row.role === 'user'
        ? Math.min(portRect.right - 8, anchorRect.right) - panelRect.left
        : Math.max(portRect.left + 8, anchorRect.left) - panelRect.left) + 'px';
      msgActions.hidden = false;
    }
  }

  log.addEventListener('pointerover', event => positionOverlays(event.target), { signal });
  log.addEventListener('focusin', event => positionOverlays(event.target), { signal });
  mainPanel?.addEventListener('pointerleave', hideFloatingActions, { signal });
  port.addEventListener('pointermove', event => {
    if (event.target === port || event.target === log) hideFloatingActions();
  }, { signal });

  codeCopyBtn?.addEventListener('click', async () => {
    if (!activePre?.isConnected) return;
    const codeNode = activePre.querySelector('code') ?? activePre;
    const ok = await writeClipboard(codeNode.textContent ?? '', codeNode);
    clearTimeout(codeCopyTimer);
    codeCopyBtn.textContent = ok ? '已复制 ✓' : '已选中';
    codeCopyTimer = setTimeout(() => { codeCopyBtn.textContent = '复制代码'; }, 1400);
  }, { signal });

  copyMsgBtn?.addEventListener('click', async () => {
    if (!activeMsgItem?.isConnected) return;
    const index = Array.prototype.indexOf.call(log.children, activeMsgItem);
    const row = rowAt(index);
    if (!row?.text) return;
    const ok = await writeClipboard(row.text, activeMsgItem.querySelector('.md-content'));
    clearTimeout(msgCopyTimer);
    copyMsgBtn.textContent = ok ? '已复制 ✓' : '已选中';
    msgCopyTimer = setTimeout(() => { copyMsgBtn.textContent = '复制'; }, 1400);
  }, { signal });

  resendMsgBtn?.addEventListener('click', () => {
    if (switchingModel || !activeMsgItem?.isConnected) return;
    const index = Array.prototype.indexOf.call(log.children, activeMsgItem);
    const row = rowAt(index);
    if (!row) return;
    const userRow = row.role === 'user' ? row : currentRows.find(r => r.runId === row.runId && r.role === 'user');
    if (!userRow) return;
    hideFloatingActions();
    const page = sender.page;
    void sender.resend(userRow.text, userRow.images).then(result => {
      if (result === false && sender.page === page) previewNote.textContent = '已保留当前草稿。请先处理草稿再重发。';
    });
  }, { signal });
  const previewNote = get('previewStatus');
  async function attachImageFiles(fileList) {
    if (!agent || input.disabled) return;
    const page = sender.page;
    const valid = () => !signal.aborted && sender.page === page;
    previewNote.textContent = '';
    for (const file of fileList) {
      if (!valid()) return;
      if (tray.full()) {
        previewNote.textContent = '单条消息最多添加 8 张图片。';
        break;
      }
      try {
        await tray.addFile(file, valid);
      } catch (err) {
        if (!valid()) return;
        previewNote.textContent = err?.message === 'SIZE'
          ? '图片超过 4 MiB 上限，请压缩后再添加。'
          : '不支持该图片格式，请使用 PNG / JPEG / WebP / GIF。';
      }
    }
    preview?.syncButtons?.();
  }
  input.addEventListener('paste', event => {
    const items = [...(event.clipboardData?.items ?? [])];
    const imageFiles = items
      .filter(item => item.kind === 'file' && /^image\//i.test(item.type))
      .map(item => item.getAsFile())
      .filter(Boolean);
    if (!imageFiles.length) return;
    event.preventDefault();
    void attachImageFiles(imageFiles);
  }, { signal });
  const inputCard = input.closest('.chat-input-card');
  if (inputCard) {
    inputCard.addEventListener('dragover', event => {
      if (!agent || !event.dataTransfer?.types?.includes('Files')) return;
      event.preventDefault();
      inputCard.classList.add('is-dragover');
    }, { signal });
    inputCard.addEventListener('dragleave', event => {
      if (!inputCard.contains(event.relatedTarget)) inputCard.classList.remove('is-dragover');
    }, { signal });
    inputCard.addEventListener('drop', event => {
      inputCard.classList.remove('is-dragover');
      const files = [...(event.dataTransfer?.files ?? [])].filter(f => /^image\/|\.(png|jpe?g|webp|gif)$/i.test(f.type || f.name));
      if (!files.length) return;
      event.preventDefault();
      void attachImageFiles(files);
    }, { signal });
  }
  const lightbox = get('imageLightbox');
  if (lightbox) {
    const lightboxStage = get('lightboxStage');
    const lightboxCaption = get('lightboxCaption');
    get('closeLightbox')?.addEventListener('click', () => lightbox.close(), { signal });
    lightbox.addEventListener('close', () => lightboxStage?.replaceChildren(), { signal });
    log.addEventListener('click', event => {
      const thumb = event.target.closest('.message-image-thumb');
      if (!thumb || !lightboxStage) return;
      const img = thumb.querySelector('img');
      if (!img?.src) return;
      const view = document.createElement('img');
      view.id = 'lightboxImg';
      view.src = img.src;
      view.alt = img.alt;
      lightboxStage.replaceChildren(view);
      lightboxCaption.textContent = img.alt;
      if (!lightbox.open) lightbox.showModal();
    }, { signal });
  }
  input.addEventListener('input', () => sender.edit(input.value), { signal });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 &&
        (get('sendKey').value !== 'modifier' || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!event.repeat && !switchingModel && !submit.disabled) void messages.sendMessage();
    }
  }, { signal });
  submit.addEventListener('click', messages.sendMessage, { signal });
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
  const { selectAgent, removeAgent, clearAgent, openModel } = bindPreferences(signal, presentation, preset =>
    window.foldModel.configure(topic?.scope ?? (agent ? { agentId: agent.id } : null), preset));
  let catalog = [];
  let defaultModel = null;
  let globalOffline = false;
  const updatePicker = bindModelPicker(signal, async choice => {
    if (switchingModel) return;
    const chosenScope = topic?.scope ?? null;
    const owner = agent;
    switchingModel = modeButton.disabled = submit.disabled = true;
    previewNote.textContent = '';
    try {
      const result = await window.foldModel.select(chosenScope, choice);
      if (result.error && owner === agent && (topic?.scope ?? null) === chosenScope) previewNote.textContent = result.error;
    } catch {
      if (owner === agent && (topic?.scope ?? null) === chosenScope) previewNote.textContent = '模型切换未确认，请核对当前模型。';
    } finally {
      switchingModel = false;
      if (!signal.aborted) {
        submit.disabled = !draftReady;
        modeButton.disabled = !window.foldModel || (!topic && !catalog.length && !defaultModel);
      }
    }
  }, openModel);
  function effectiveModelState() {
    const scoped = topic?.scope ? modes.get(topic.scope) : undefined;
    if (scoped && (scoped.online || scoped.explicitOffline)) return scoped;
    if (!globalOffline && defaultModel) {
      return {
        online: true,
        modelId: defaultModel.modelId,
        provider: defaultModel.provider,
        reasoningEffort: defaultModel.reasoningEffort ?? null,
        usage: scoped?.usage ?? null,
        providers: scoped?.providers ?? [],
      };
    }
    return scoped ?? { online: false, modelId: null, usage: null, providers: [] };
  }
  function showModel() {
    const state = effectiveModelState();
    const { modelId, online, usage } = state;
    updatePicker(state, catalog);
    modeButton.disabled = switchingModel || !window.foldModel || (!topic && !catalog.length && !defaultModel);
    get('modelDetail').textContent = online ? modelId + ' · ' + state.provider : '本地离线回声';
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
      defaultModel = result.defaultModel ?? null;
      globalOffline = !!result.globalOffline;
      showModel();
    }
    refreshCatalog();
    const unsubscribe = window.foldModel.subscribe(({ global, scope, created, renamed, titleError, ...state }) => {
      if (global) {
        latest = undefined;
        if (state.providers) catalog = state.providers;
        defaultModel = state.defaultModel ?? null;
        globalOffline = !!state.globalOffline;
        showModel();
        return;
      }
      if (titleError) {
        if (topic?.scope === scope) status.textContent = '标题未保存，可手动改名。';
        return;
      }
      if (renamed) {
        const group = byAgent.get(renamed.agentId);
        const index = group.findIndex(row => row.id === renamed.id);
        group[index].name = renamed.name;
        if (agent?.id === renamed.agentId) {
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
      if (state.modelId || state.explicitOffline) modes.set(scope, state);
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
    const delTopicBtn = get('deleteTopic');
    if (delTopicBtn) delTopicBtn.disabled = false;
    input.disabled = false;
    selected.set(item.agentId, item.scope);
    preview?.(item.scope, true, agent);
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
    const delAgentBtn = get('deleteAgent');
    if (delAgentBtn) delAgentBtn.disabled = false;
    firstStep.hidden = true;
    topicList.replaceChildren();
    activeTopic = topic = null;
    const group = byAgent.get(item.id);
    const previous = selected.has(item.id) ? selected.get(item.id) : group[0]?.scope;
    if (!group.length) {
      showModel();
      get('renameTopic').disabled = true;
      const delTopicBtn = get('deleteTopic');
      if (delTopicBtn) delTopicBtn.disabled = true;
      input.disabled = false;
      get('topicName').textContent = '新对话';
      preview?.(null, true, agent);
      sender.compose(agent, createFirst);
    }
    let matched = false;
    for (const entry of group) {
      const node = addTopic(entry);
      if (entry.scope === previous) {
        matched = true;
        chooseTopic(node, entry);
      }
    }
    if (group.length && !matched) {
      chooseTopic(topicList.firstElementChild.firstElementChild, group[0]);
    }
  }
  function addAgent(item) {
    if (!byAgent.has(item.id)) byAgent.set(item.id, []);
    const button = listButton(agentList, 'agent', item.name);
    button.dataset.order = agentList.childElementCount;
    button._agentItem = item;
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
  function resetToEmptyTopics() {
    activeTopic = topic = null;
    if (agent) selected.delete(agent.id);
    showModel();
    get('renameTopic').disabled = true;
    const delTopicBtn = get('deleteTopic');
    if (delTopicBtn) delTopicBtn.disabled = true;
    input.disabled = false;
    get('topicName').textContent = '新对话';
    preview?.(null, true, agent);
    sender.compose(agent, createFirst);
  }
  function handleRemoved(result) {
    if (result?.draftOnly) {
      if (!agent) return;
      const group = byAgent.get(agent.id);
      if (group?.at(-1)?.scope === null) {
        group.pop();
        topicList.lastElementChild?.remove();
        sender.forget(agent);
      }
      if (group?.length) {
        chooseTopic(topicList.lastElementChild.firstElementChild, group.at(-1));
      } else {
        resetToEmptyTopics();
      }
      return;
    }
    if (!result?.deleted) return;
    if (result.scope) {
      const group = byAgent.get(result.agentId);
      const idx = group ? group.findIndex(t => t.id === result.id) : -1;
      if (idx >= 0) group.splice(idx, 1);
      for (let i = topics.length - 1; i >= 0; i--) {
        if (topics[i].scope === result.scope) topics.splice(i, 1);
      }
      modes.delete(result.scope);
      fold.forget?.(result.scope);
      sender.forget(result.scope);
      if (selected.get(result.agentId) === result.scope) selected.delete(result.agentId);
      if (agent?.id === result.agentId) {
        topicList.children[idx]?.remove();
        if (group?.length) {
          const nextIdx = Math.min(Math.max(0, idx), group.length - 1);
          chooseTopic(topicList.children[nextIdx].firstElementChild, group[nextIdx]);
        } else {
          resetToEmptyTopics();
        }
      }
      return;
    }
    const agentButtons = [...agentList.children].map(li => li.firstElementChild);
    const idx = agentButtons.findIndex(btn => btn?._agentItem?.id === result.id);
    for (const s of result.scopes ?? []) {
      modes.delete(s);
      fold.forget?.(s);
      sender.forget(s);
    }
    for (let i = topics.length - 1; i >= 0; i--) {
      if (topics[i].agentId === result.id) topics.splice(i, 1);
    }
    if (agent?.id === result.id) sender.forget(agent);
    byAgent.delete(result.id);
    selected.delete(result.id);
    art.remove(result.id);
    removeAgent(result.id);
    if (idx >= 0) agentList.children[idx]?.remove();
    [...agentList.children].forEach((li, i) => {
      li.firstElementChild.dataset.order = String(i + 1);
    });
    if (agentList.childElementCount > 0) {
      const nextIdx = Math.min(Math.max(0, idx), agentList.childElementCount - 1);
      const nextBtn = agentList.children[nextIdx].firstElementChild;
      activeAgent = null;
      chooseAgent(nextBtn, nextBtn._agentItem);
    } else {
      activeAgent = activeTopic = agent = topic = null;
      topicList.replaceChildren();
      clearAgent();
      get('currentChatAgentName').textContent = '选择助手';
      get('topicName').textContent = '';
      for (const id of ['renameAgent', 'deleteAgent', 'createTopic', 'quickNewTopicBtn', 'renameTopic', 'deleteTopic']) {
        const el = get(id);
        if (el) el.disabled = true;
      }
      input.disabled = true;
      preview?.(null, false);
      sender.select(null);
      showModel();
      status.textContent = '请先新建助手';
      firstStep.hidden = false;
    }
  }
  get('createAgent').disabled = false;
  mountEditor(
    directory,
    () => ({ agent, topic, hasDraft: !!agent && byAgent.get(agent.id)?.at(-1)?.scope === null }),
    apply,
    signal,
    handleRemoved
  );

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

export async function bootDirectory(registry, presentation) {
  get('messageInput').disabled = true;
  get('sendMessageBtn').disabled = true;
  try {
    const agents = await registry.listAgents();
    if (!Array.isArray(agents)) throw new Error('Directory unavailable');
    const groups = await Promise.all(agents.map(a => registry.listTopics(a.id)));
    if (!groups.every(Array.isArray)) throw new Error('Topics unavailable');
    mountShell({ agents, topics: groups.flat() }, registry, presentation);
  } catch {
    get('status').textContent = '无法加载本地目录，请重新打开窗口';
  }
}


