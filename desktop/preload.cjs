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
