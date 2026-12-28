// Threadfold adapter for the VCPChat surface. Only the Fold session owns durable
// history and model requests. The renderer gets a disposable display projection.
import { createMainChatComposition } from '../modules/renderer/mainChatComposition.js';
import { createMessageRenderer } from '../modules/messageRenderer.js';
import { createStreamProjection } from '../modules/renderer/streamManager.js';
import { createStreamTransientHistory } from '../modules/chat/streamTransientHistory.js';
import { disposeMessageMedia, sameRowImages, setMessageImages, setMessageState, visibleText } from '../desktop/vchat/render/bubble.mjs';

const ref = value => ({ get: () => value, set: next => { value = next; } });
const idFor = row => row.role + '-' + row.runId;
const unavailable = async () => { throw new Error('Threadfold owns history writes'); };
const userAvatar = new URL('../assets/default_user_avatar.png', import.meta.url).href;
const assistantAvatar = new URL('../assets/default_avatar.png', import.meta.url).href;

function followViewport(root, signal) {
  const port = root.closest('.chat-messages-container') || root;
  let pinned = true;
  function scrollToBottom({ force = false } = {}) {
    if (force) pinned = true;
    if (pinned) port.scrollTop = port.scrollHeight;
  }
  port.addEventListener('scroll', () => {
    pinned = port.scrollHeight - port.clientHeight - port.scrollTop < 60;
  }, { signal, passive: true });
  const observer = new ResizeObserver(() => scrollToBottom());
  observer.observe(root);
  if (port !== root) observer.observe(port);
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  return {
    scrollToBottom,
    captureChatScrollFollow: () => ({ followBottom: pinned }),
    resetChatScrollFollow: () => { pinned = true; },
  };
}

// The native Markdown pipeline owns .md-content. Fold UI (including optional
// provider reasoning) stays outside it so morphdom and terminal paint preserve it.
function decorate(item, row, previous) {
  if (!item) return;
  if (!item.classList.contains('threadfold-message')) {
    item.classList.add('threadfold-message');
    const state = item.ownerDocument.createElement('span');
    state.className = 'message-state';
    item.querySelector('.name-time-block').append(state);
    previous = undefined;
  }
  // Fold turns have no timestamps. Do not display a made-up time on re-open.
  item.querySelector('.name-time-block > .message-timestamp')?.remove();
  if (!sameRowImages(previous?.images, row.images)) setMessageImages(item, row.images);
  setMessageState(item, row, previous);
  const body = item.querySelector('.md-content');
  if (row.role === 'user') body.hidden = !row.text && !!row.images?.length;
  if (row.role === 'assistant' && row.state === 'completed' && !visibleText.test(body.textContent) &&
      !body.querySelector('hr,canvas,img,svg,video,audio,iframe,.katex,.html-preview,.vcp-html-preview-container') &&
      item.dataset.vcpDomEvicted !== 'true') {
    const hint = item.ownerDocument.createElement('small');
    hint.textContent = '回复中没有可显示的正文，可复制原文查看。';
    body.replaceChildren(hint);
  }
}

export function mountRenderer({ root, signal, send, stop, settings = {} }) {
  const win = root.ownerDocument.defaultView;
  const lifetime = new AbortController();
  const uiHelper = followViewport(root, lifetime.signal);
  const history = ref([]), topic = ref(null), selection = ref(null);
  const repository = {
    getHistory: async (_id, _type, scope) => scope === topic.get() ? history.get() : [],
    saveHistory: unavailable,
  };
  const transient = createStreamTransientHistory({
    repository, currentHistory: { get: history.get, replace: history.set },
  });
  const stream = createStreamProjection();
  const renderer = createMessageRenderer({
    streamManager: stream, enableContextMenu: false, enableMiddleClick: false, exposeGlobalCommands: false,
  });
  const renderDependencies = {
    chatMessagesDiv: root, currentChatHistoryRef: history, currentSelectedItemRef: selection,
    currentTopicIdRef: topic, transientStreamHistory: transient, chatRepository: repository,
    historyMutationAuthority: { replace: unavailable },
    globalSettingsRef: ref({
      enableSmoothStreaming: !win.matchMedia('(prefers-reduced-motion: reduce)').matches,
      smoothStreamIntervalMs: 16, minChunkBufferSize: 2, userUseThemeColorsInChat: true,
      userAvatarUrl: userAvatar, userName: '你', ...settings,
    }),
    electronAPI: Object.freeze({ getEmoticonLibrary: async () => [] }),
    markedInstance: new win.marked.Marked({ gfm: true, breaks: true, tables: true }),
    morphdom: win.morphdom, uiHelper,
    summarizeTopicFromMessages: async () => null, handleCreateBranch: unavailable,
  };
  const composition = createMainChatComposition({
    root, messageInput: root.ownerDocument.getElementById('messageInput'),
    messageRenderer: renderer, streamProjection: stream, chatRepository: repository,
    renderDependencies, settings: renderDependencies.globalSettingsRef.get,
    chatManager: { sendMessage: send }, interrupt: stop, chatWindow: win,
    currentSelection: selection.get, currentTopicId: topic.get,
  });
  const { domRenderer: dom, surface } = composition;
  root.dataset.renderer = 'vchat';
  let generation = 0, settled = [], live, pending, busy = false;
  const element = row => root.querySelector(':scope > .message-item[data-message-id="' + CSS.escape(idFor(row)) + '"]');
  function model(row) {
    const { id, name } = selection.get();
    return { id: idFor(row), role: row.role, content: row.text,
      ...(row.role === 'assistant' ? { agentId: id, name, avatarUrl: assistantAvatar } : {}) };
  }
  function dropDraft() {
    if (!live) return;
    dom.discardStreaming(idFor(live));
    dom.removeMessage(idFor(live), false);
    live = undefined;
  }
  function clear(scope) {
    generation++;
    dropDraft();
    for (const item of root.children) disposeMessageMedia(item);
    dom.clear();
    root.removeAttribute('aria-busy');
    root.inert = false;
    topic.set(scope);
    const name = root.ownerDocument.getElementById('currentChatAgentName')?.textContent.trim() || 'AI';
    selection.set({ id: scope, type: 'agent', name, avatarUrl: assistantAvatar, config: { useThemeColorsInChat: true } });
    settled = [];
  }
  async function paint(rows, draft) {
    // Non-append revisions (including changed source text) require a fresh mount.
    if (rows !== settled && settled.some((row, i) => !rows[i] || idFor(rows[i]) !== idFor(row) || row.text !== rows[i].text)) {
      clear(topic.get());
    }
    const page = generation;
    const next = rows[settled.length];
    if (live && (!next || idFor(next) !== idFor(live)) &&
        (!draft || draft.runId !== live.runId || !draft.text.startsWith(live.text))) dropDraft();
    if (!settled.length && rows.length > 1) {
      const snapshot = rows.map(model);
      history.set(snapshot);
      // VChat mounts the newest messages first and prepends older batches.
      // Until the final batch, DOM offsets cannot identify Fold's source rows.
      root.setAttribute('aria-busy', 'true');
      root.inert = true;
      await dom.renderHistory(snapshot, { initialBatch: 20, batchSize: 64, batchDelay: 0 });
      if (page !== generation) return false;
      // VChat leaves its temporary scroll spacer after batched history. Fold's
      // navigation and copy actions map one direct child to one immutable row.
      root.querySelector(':scope > .vcp-subpixel-spacer')?.remove();
      const nodes = Array.from(root.children);
      if (nodes.length !== rows.length || nodes.some((node, i) => node.dataset.messageId !== idFor(rows[i]))) {
        throw new Error('Incomplete VChat history projection');
      }
      rows.forEach((row, i) => decorate(nodes[i], row));
      root.inert = false;
      root.removeAttribute('aria-busy');
    } else if (rows !== settled) {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (settled[i] === row) continue;
        let previous = settled[i];
        if (!previous && live && idFor(row) === idFor(live)) {
          previous = live;
          await dom.projectStreamTerminal(idFor(row), row.state === 'completed' ? 'stop' : 'error',
            { agentId: row.scope, topicId: row.scope }, { fullResponse: row.text, terminalMessage: model(row) });
          if (page !== generation) return false;
          live = undefined;
        } else if (!previous) {
          const message = model(row);
          history.set([...history.get(), message]);
          await dom.renderMessage(message);
          if (page !== generation) return false;
        }
        decorate(element(row), row, previous);
      }
    }
    settled = rows;
    if (draft) {
      if (!live) {
        live = { ...draft, text: '', state: undefined };
        const item = await dom.startStreaming({ ...model(live), topicId: draft.scope, isThinking: true });
        if (page !== generation) return false;
        if (!item) throw new Error('VChat did not mount its stream');
      }
      const delta = draft.text.slice(live.text.length);
      if (delta) dom.appendStreaming(idFor(draft), delta, { agentId: draft.scope, topicId: draft.scope });
      decorate(element(draft), draft, live);
      live = draft;
    }
    uiHelper.scrollToBottom();
    return true;
  }
  // Only the newest snapshot waiting behind an async mount is needed. Each
  // snapshot contains the full current draft, so skipping one loses no bytes.
  async function drain() {
    busy = true;
    while (pending) {
      const job = pending;
      pending = null;
      const page = generation;
      try { job.resolve(await paint(job.rows, job.draft)); }
      catch (error) {
        if (page !== generation || lifetime.signal.aborted) job.resolve(false);
        else {
          console.error('VChat projection failed', error);
          clear(topic.get());
          job.reject(error);
        }
      }
    }
    busy = false;
  }
  function update(rows, draft) {
    if (lifetime.signal.aborted) return Promise.resolve(false);
    const scope = rows[0]?.scope ?? draft?.scope ?? null;
    if (scope !== topic.get()) clear(scope);
    pending?.resolve(false);
    const job = pending = { rows, draft, ...Promise.withResolvers() };
    if (!busy) void drain();
    return job.promise;
  }
  async function dispose() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    pending?.resolve(false);
    pending = null;
    clear(null);
    await composition.dispose();
    transient.dispose();
    delete root.dataset.renderer;
  }
  signal?.addEventListener('abort', dispose, { once: true });
  function sendMessage() {
    if (surface.operations.state.status === 'idle') return surface.sendMessage();
  }
  return { update, dispose, sendMessage };
}
