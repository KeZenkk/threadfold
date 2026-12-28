// VCPChat list/theme wiring adapted for Threadfold; see SOURCES.md.
import { registeredFold, topicTitle } from './registered.mjs';
import { mountEditor } from './sidebar/editor.mjs';
import { mountPreview } from './workspace/preview.mjs';
import { bindNavigation, bindTurns } from './navigation.mjs';
import { bindPreferences } from './preferences.mjs';
import { matchShortcut, isRecordingShortcut } from './shortcuts.mjs';
import { readHarness, subscribeHarness } from './harness-schema.mjs';
import { bindAgentArt } from './agent-art.mjs';
import { bindModelPicker } from './model-picker.mjs';
import { mountMotion } from './motion.mjs';
import { images } from './attachments/images.mjs';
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
  let sender;
  const tray = images(get('attachmentPreviewArea'), items => sender?.setImages(items));
  const preview = window.foldPreview && mountPreview(window.foldPreview, signal, tray);
  get('previewTools').hidden = !preview;
  const input = get('messageInput');
  const submit = get('sendMessageBtn');
  const steerBtn = get('steerMessageBtn');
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
  const recallMsgBtn = get('recallMsgBtn');
  const deleteMsgBtn = get('deleteMsgBtn');
  const resendMsgBtn = get('resendMsgBtn');
  const messages = mountMessages(log, port);
  let currentRows = [];
  let currentDraft = null;
  const historyRow = item => currentRows[Array.prototype.indexOf.call(log.children, item)];
  const canEditTurn = row => !!row?.runId && !['running', 'sending', 'saving'].includes(status.dataset.phase);
  let activePre = null;
  let activeMsgItem = null;
  let codeCopyTimer = 0;
  let msgCopyTimer = 0;
  let hoverItem = null;
  let hoverPre = null;
  let intentTimer = 0;
  let leaveTimer = 0;
  let overlayFrame = 0;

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

  function hideMessageActions() {
    clearTimeout(leaveTimer);
    leaveTimer = 0;
    activeMsgItem = null;
    msgActions.hidden = true;
  }

  function hideFloatingActions() {
    clearTimeout(intentTimer);
    intentTimer = 0;
    cancelAnimationFrame(overlayFrame);
    overlayFrame = 0;
    hoverItem = hoverPre = activePre = null;
    codeCopyBtn.hidden = true;
    hideMessageActions();
  }
  signal.addEventListener('abort', hideFloatingActions, { once: true });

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

  function show({ text, images: draftImages = [], canSend, canSteer, phase, status: label, attention }) {
    if (input.value !== text) { input.value = text; resizeInput(); }
    void tray.set(draftImages).then(() => preview?.syncButtons?.());
    if (submit.disabled === canSend) submit.disabled = !canSend;
    steerBtn.hidden = !canSteer;
    if (status.textContent !== label) {
      status.textContent = label;
      status.classList.toggle('attention', attention);
    }
    if (status.dataset.phase !== phase) {
      if (phase !== 'idle') motion.clearGlint();
      hideFloatingActions();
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
  let activeAgent, activeTopic, agent, topic;
  const modes = new Map();
  const updateTurns = bindTurns(signal);
  sender = createSend(fold, show, (rows, draft) => {
    const prevScope = currentRows[0]?.scope ?? currentDraft?.scope;
    const nextScope = rows[0]?.scope ?? draft?.scope;
    currentRows = rows;
    currentDraft = draft ?? null;
    if ((!rows.length && !draft) || nextScope !== prevScope) hideFloatingActions();
    messages.update(rows, draft);
    updateTurns(rows, draft);
    syncJumpBottom();
  }, {
    splitDraft: true,
    allowSteer: () => {
      const h = readHarness();
      return h.executionMode !== 'chat' && h.steerMode === 'coalesce' && Boolean(modes.get(topic?.scope)?.online);
    },
  });

  port.addEventListener('scroll', () => {
    syncJumpBottom();
    if (msgActions.hidden && codeCopyBtn.hidden) return;
    if (!hoverItem?.querySelector('.md-content:not([hidden]):hover, .message-attachments:hover')) {
      hideFloatingActions();
      return;
    }
    queueOverlays();
  }, { signal, passive: true });
  if (jumpBottom) {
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

  function queueOverlays() {
    if (!overlayFrame) overlayFrame = requestAnimationFrame(positionOverlays);
  }

  function trackOverlays({ target }) {
    if (codeCopyBtn.contains(target)) return;
    const hit = target.closest('#chatMessages .md-content:not([hidden]), #chatMessages .message-attachments, #msgActions');
    const item = hit === msgActions ? activeMsgItem : hit?.closest('.message-item') ?? null;
    const pre = item && hit !== msgActions ? target.closest('pre:not([hidden])') : null;
    if (pre !== hoverPre) {
      hoverPre = pre;
      if (pre) queueOverlays();
      else {
        activePre = null;
        codeCopyBtn.hidden = true;
      }
    }
    if (item === hoverItem) return;
    hoverItem = item;
    clearTimeout(intentTimer);
    intentTimer = 0;
    if (item === activeMsgItem) {
      clearTimeout(leaveTimer);
      leaveTimer = 0;
      return;
    }
    // Keep the previous item actionable across the gap, without extending the grace on every move.
    if (activeMsgItem && !leaveTimer) leaveTimer = setTimeout(hideMessageActions, 120);
    if (item) intentTimer = setTimeout(() => {
      intentTimer = 0;
      queueOverlays();
    }, 75);
  }

  function positionOverlays() {
    overlayFrame = 0;
    const item = intentTimer ? null : hoverItem;
    const pre = hoverPre;
    if (!item && !pre) return;
    const panelRect = mainPanel.getBoundingClientRect();
    const portRect = port.getBoundingClientRect();
    const preRect = pre?.getBoundingClientRect();
    const anchorRect = item?.querySelector('.md-content:not([hidden]), .message-attachments')?.getBoundingClientRect();

    if (preRect) {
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
    }
    if (!item) return;
    const row = historyRow(item);
    if (!row || ['pending', 'running', 'starting', 'saving'].includes(row.state) || !anchorRect ||
        anchorRect.bottom <= portRect.top + 16 || anchorRect.top >= portRect.bottom - 12) {
      return hideMessageActions();
    }
    if (activeMsgItem !== item) {
      clearTimeout(leaveTimer);
      leaveTimer = 0;
      activeMsgItem = item;
      clearTimeout(msgCopyTimer);
      copyMsgBtn.textContent = '复制';
      copyMsgBtn.hidden = !row.text;
      recallMsgBtn.hidden = deleteMsgBtn.hidden = !canEditTurn(row);
      const userRow = row.role === 'user' ? row : currentRows.find(r => r.runId === row.runId && r.role === 'user');
      const retryable = Boolean(userRow && (
        row.state === 'failed' || row.state === 'interrupted' || row.state === 'cancelled' ||
        userRow.state === 'failed' || userRow.state === 'interrupted' || userRow.state === 'cancelled'
      ));
      resendMsgBtn.hidden = !retryable;
      if (copyMsgBtn.hidden && resendMsgBtn.hidden && recallMsgBtn.hidden) return hideMessageActions();
    }
    let align = row.role === 'user' ? 'end' : 'start';
    let left = align === 'end' ? anchorRect.right - 2 : anchorRect.left + 2;
    let top = anchorRect.bottom + 4;
    if (anchorRect.bottom + 30 > portRect.bottom) {
      if (row.role !== 'user' && anchorRect.right + 148 <= portRect.right - 8) {
        left = anchorRect.right + 6;
        top = Math.min(portRect.bottom - 30, Math.max(portRect.top + 4, anchorRect.bottom - 26));
      } else {
        align = 'end';
        left = Math.min(portRect.right - 10, anchorRect.right - 6);
        top = Math.max(portRect.top + 6, anchorRect.top + 6);
      }
    }
    msgActions.dataset.align = align;
    msgActions.style.top = (top - panelRect.top) + 'px';
    msgActions.style.left = (left - panelRect.left) + 'px';
    msgActions.hidden = false;
  }

  mainPanel.addEventListener('pointerover', trackOverlays, { signal });
  mainPanel.addEventListener('pointermove', trackOverlays, { signal });
  mainPanel.addEventListener('pointerleave', trackOverlays, { signal });
  log.addEventListener('focusin', trackOverlays, { signal });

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
    const row = historyRow(activeMsgItem);
    if (!row?.text) return;
    const ok = await writeClipboard(row.text, activeMsgItem.querySelector('.md-content'));
    clearTimeout(msgCopyTimer);
    copyMsgBtn.textContent = ok ? '已复制 ✓' : '已选中';
    msgCopyTimer = setTimeout(() => { copyMsgBtn.textContent = '复制'; }, 1400);
  }, { signal });

  async function editTurn(event) {
    const row = historyRow(activeMsgItem);
    if (!canEditTurn(row)) return;
    try {
      if (event.currentTarget === recallMsgBtn) await sender.recallTurn?.(row.runId);
      else await sender.removeTurn?.(row.runId);
    } finally {
      hideFloatingActions();
    }
  }
  recallMsgBtn.addEventListener('click', editTurn, { signal });
  deleteMsgBtn.addEventListener('click', editTurn, { signal });

  resendMsgBtn?.addEventListener('click', () => {
    if (!activeMsgItem?.isConnected) return;
    const row = historyRow(activeMsgItem);
    if (!row) return;
    const userRow = row.role === 'user' ? row : currentRows.find(r => r.runId === row.runId && r.role === 'user');
    if (!userRow) return;
    hideFloatingActions();
    void sender.resend(userRow.text, userRow.images);
  }, { signal });
  const previewNote = get('previewStatus');
  async function attachImageFiles(fileList) {
    if (!agent || input.disabled) return;
    previewNote.textContent = '';
    for (const file of fileList) {
      if (tray.full()) {
        previewNote.textContent = '单条消息最多添加 8 张图片。';
        break;
      }
      try {
        await tray.addFile(file, () => !signal.aborted);
      } catch (err) {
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
      if (!event.repeat) sender.send();
    }
  }, { signal });
  submit.addEventListener('click', sender.send, { signal });
  steerBtn.addEventListener('click', () => sender.steer(), { signal });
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
  const modeButton = get('runMode');
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || isRecordingShortcut()) return;
    if (matchShortcut(event, 'zoomIn')) {
      event.preventDefault();
      return window.windowControls?.zoom?.('zoom-in');
    }
    if (matchShortcut(event, 'zoomOut')) {
      event.preventDefault();
      return window.windowControls?.zoom?.('zoom-out');
    }
    if (matchShortcut(event, 'zoomReset')) {
      event.preventDefault();
      return window.windowControls?.zoom?.('zoom-reset');
    }
    if (document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape') {
      if (compact.matches && !sidebar.hidden) {
        expand(false);
        toggle.focus();
      } else if (status.dataset.phase === 'running') {
        event.preventDefault();
        stop.click();
      }
    } else if (matchShortcut(event, 'newTopic')) {
      event.preventDefault();
      const quick = get('quickNewTopicBtn');
      const button = quick && !quick.disabled ? quick : get('createTopic');
      if (!button.disabled) button.click();
    } else if (matchShortcut(event, 'toggleSidebar')) {
      event.preventDefault();
      toggle.click();
    } else if (matchShortcut(event, 'toggleInspector')) {
      event.preventDefault();
      get('toggleInspector')?.click();
    } else if (matchShortcut(event, 'openModelPicker')) {
      event.preventDefault();
      modeButton?.click();
    } else if (matchShortcut(event, 'focusInput')) {
      event.preventDefault();
      if (!input.disabled) input.focus();
    }
  }, { signal });
  get('nextUiMainPanel').addEventListener('pointerdown', event => {
    if (compact.matches && !sidebar.hidden && !toggle.contains(event.target)) expand(false);
  }, { signal });

  const firstStep = get('firstStep');
  const firstAction = get('firstStepAction');
  firstAction.addEventListener('click', () => get('createAgent').click(), { signal });
  const prefs = bindPreferences(signal, preset =>
    window.foldModel.configure(topic?.scope ?? (agent ? { agentId: agent.id } : null), preset));
  const { selectAgent, removeAgent, clearAgent } = prefs;
  const harnessButton = get('openHarnessBtn');
  const openHarness = () => prefs.openSection('prefCapabilities');
  harnessButton.addEventListener('click', openHarness, { signal });
  get('inspectHarness').addEventListener('click', openHarness, { signal });
  let webSearchReady = false;
  function showHarness({ executionMode, safeFold, foldThreshold, inkHandoff, urlFetch, endpoints }) {
    const builtinCount = Number(urlFetch === 'ask') + Number(webSearchReady);
    const activeExt = endpoints.filter(item => item.enabled).length;
    harnessButton.classList.toggle('is-configured', executionMode !== 'chat' || safeFold === 'auto' ||
      inkHandoff === 'session' || builtinCount > 0 || endpoints.length > 0);
    get('harnessExecution').textContent = get('executionMode').selectedOptions[0].label;
    get('harnessFold').textContent = safeFold === 'auto' ? `自动 · ${foldThreshold}%` : '关闭';
    get('harnessEndpoints').textContent = `${builtinCount + activeExt} 启用`;
  }
  // The settings binding publishes the initial status as well as subsequent key changes.
  window.addEventListener('fold:webtools-changed', ({ detail }) => {
    if (webSearchReady === detail.braveConfigured) return;
    webSearchReady = detail.braveConfigured;
    showHarness(readHarness());
  }, { signal });
  const unsubscribeHarness = subscribeHarness(state => {
    showHarness(state);
    if (status.dataset.phase === 'running') sender.select(topic.scope);
  });
  signal.addEventListener('abort', unsubscribeHarness, { once: true });
  let catalog = [];
  let defaultModel = null;
  let globalOffline = false;
  const updatePicker = bindModelPicker(signal, async choice => {
    const chosenScope = topic?.scope ?? null;
    const result = await window.foldModel.select(chosenScope, choice);
    if (result.error && (topic?.scope ?? null) === chosenScope) {
      previewNote.textContent = result.error;
    }
  }, preset => prefs.openSection('modelPanel', preset));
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
    modeButton.disabled = !window.foldModel || (!topic && !catalog.length && !defaultModel);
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
    preview?.(item.scope, true);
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
      preview?.(null, true);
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
    preview?.(null, true);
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
