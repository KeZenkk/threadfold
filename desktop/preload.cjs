'use strict';
const { contextBridge, ipcRenderer } = require('electron');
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
  catalog: scope => ipcRenderer.invoke('fold:catalog', scope),
  switchTo: (scope, token) => ipcRenderer.invoke('fold:switch', scope, token),
  select: (scope, online) => ipcRenderer.invoke('fold:select-model', scope, online),
  async configure(scope) {
    const dialog = document.getElementById('preferences');
    if (!dialog.open) return { error: '请先打开设置。' };
    const slot = document.getElementById('modelPanel');
    function place() {
      const { x, y, width, height } = slot.getBoundingClientRect();
      ipcRenderer.send('fold:panel', { x: Math.round(x), y: Math.round(y),
        width: Math.round(width), height: Math.round(height), dark: document.body.dataset.vcpTheme === 'dark' });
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
    const [result] = await Promise.all([ipcRenderer.invoke('fold:configure', scope),
      Promise.allSettled(dialog.getAnimations().map(a => a.finished))]);
    if (closed || result.error) return result;
    ipcRenderer.on('fold:close-preferences', close);
    size.observe(slot);
    theme.observe(document.body, { attributes: true, attributeFilter: ['data-vcp-theme'] });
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

const preview = (op, data) => ipcRenderer.invoke('fold:preview', { v: 1, op, ...data });
contextBridge.exposeInMainWorld('foldPreview', {
  clear: () => preview('clear'),
  pickImage: () => preview('pickImage'),
  pickWorkspace: () => preview('pickWorkspace'),
  list: handle => preview('list', { handle }),
  read: handle => preview('read', { handle }),
  revoke: handle => preview('revoke', { handle }),
});
