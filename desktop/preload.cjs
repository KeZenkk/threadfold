'use strict';
const { contextBridge, ipcRenderer, webFrame } = require('electron');
const invoke = (scope, op, data) => ipcRenderer.invoke('fold:command', { v: 1, scope, op, ...data });
contextBridge.exposeInMainWorld('fold', {
  snapshot: (scope, revision = -1) => invoke(scope, 'snapshot', { revision }),
  send: (scope, requestId, revision, user) => invoke(scope, 'send', { requestId, revision, user }),
  stop: (scope, runId) => invoke(scope, 'stop', { runId }),
  retry: (scope, runId) => invoke(scope, 'retry', { runId }),
  subscribe(fn) {
    const listener = (_, event) => fn(event);
    ipcRenderer.on('fold:changed', listener);
    return () => ipcRenderer.removeListener('fold:changed', listener);
  },
});

contextBridge.exposeInMainWorld('windowControls', {
  minimize: () => ipcRenderer.send('fold:window', 'minimize'),
  maximize: () => ipcRenderer.send('fold:window', 'maximize'),
  close: () => ipcRenderer.send('fold:window', 'close'),
});

contextBridge.exposeInMainWorld('foldModel', {
  select: (scope, choice) => ipcRenderer.invoke('fold:select-model', scope, choice),
  catalog: () => ipcRenderer.invoke('fold:catalog'),
  async configure(scope, preset) {
    const dialog = document.getElementById('preferences');
    if (!dialog.open) return { error: '请先打开设置。' };
    const slot = document.getElementById('modelPanel');
    function place() {
      const rect = slot.getBoundingClientRect();
      const zoom = webFrame.getZoomFactor();
      const x = Math.round(rect.left * zoom), y = Math.round(rect.top * zoom);
      ipcRenderer.send('fold:panel', { x, y, width: Math.round(rect.right * zoom) - x,
        height: Math.round(rect.bottom * zoom) - y, dark: document.body.dataset.vcpTheme === 'dark' });
    }
    const size = new ResizeObserver(place);
    const theme = new MutationObserver(place);
    const close = () => dialog.close();
    let closed = false;
    dialog.addEventListener('beforetoggle', () => {
      closed = true;
      size.disconnect();
      theme.disconnect();
      window.removeEventListener('resize', place);
      ipcRenderer.removeListener('fold:close-preferences', close);
      ipcRenderer.send('fold:panel', null);
    }, { once: true });
    const [result] = await Promise.all([ipcRenderer.invoke('fold:configure', scope, preset),
      Promise.allSettled(dialog.getAnimations().map(a => a.finished))]);
    if (closed || result.error) return result;
    ipcRenderer.on('fold:close-preferences', close);
    size.observe(slot);
    theme.observe(document.body, { attributes: true, attributeFilter: ['data-vcp-theme'] });
    theme.observe(slot, { attributes: true, attributeFilter: ['hidden'] });
    place();
    window.addEventListener('resize', place);
    return result;
  },
  subscribe(callback) {
    const listener = (_, state) => callback(state);
    ipcRenderer.on('fold:mode', listener);
    return () => ipcRenderer.removeListener('fold:mode', listener);
  },
});

const directory = (op, data) => ipcRenderer.invoke('fold:registry', { v: 1, op, ...data });
contextBridge.exposeInMainWorld('foldRegistry', {
  listAgents: () => directory('listAgents'),
  listTopics: agentId => directory('listTopics', { agentId }),
  select: (agentId, id) => directory('select', { agentId, id }),
  createAgent: name => directory('createAgent', { name }),
  renameAgent: (id, name) => directory('renameAgent', { id, name }),
  createTopic: (agentId, name) => directory('createTopic', { agentId, name }),
  renameTopic: (agentId, id, name) => directory('renameTopic', { agentId, id, name }),
});

contextBridge.exposeInMainWorld('foldArt', {
  image: (agentId, kind, op) => ipcRenderer.invoke('fold:art', agentId, kind, op),
});

const preview = (op, data) => ipcRenderer.invoke('fold:preview', { v: 1, op, ...data });
contextBridge.exposeInMainWorld('foldPreview', {
  inlineHtml: (id, rect, source) => ipcRenderer.invoke('fold:html-inline', id, rect, source),
  onHtmlSize(callback) {
    const notify = (_, id, height) => callback(id, height);
    ipcRenderer.on('fold:html-size', notify);
    return () => ipcRenderer.removeListener('fold:html-size', notify);
  },
  openHtml: source => ipcRenderer.invoke('fold:html-preview', source),
  clear: () => preview('clear'),
  pickImage: () => preview('pickImage'),
  pickWorkspace: () => preview('pickWorkspace'),
  list: handle => preview('list', { handle }),
  read: handle => preview('read', { handle }),
  revoke: handle => preview('revoke', { handle }),
});
