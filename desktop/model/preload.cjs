'use strict';
const { contextBridge, ipcRenderer } = require('electron');

ipcRenderer.on('fold:appearance', (_, dark) => {
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
});

async function invoke(request) {
  try {
    return await ipcRenderer.invoke('fold:setup', request);
  } catch {
    return { error: '无法连接模型设置服务，请重试。' };
  }
}

contextBridge.exposeInMainWorld('modelSetup', {
  init: () => invoke({ op: 'init' }),
  close: () => invoke({ op: 'close' }),
  files: () => invoke({ op: 'files' }),
  apply: ({ config, key, system, remember }) => invoke({ op: 'apply', config, key, system, remember }),
  note: allow => invoke({ op: allow ? 'allowNote' : 'denyNote' }),
  recall: allow => invoke({ op: allow ? 'allowRecall' : 'denyRecall' }),
  offline: () => invoke({ op: 'offline' }),
  clear: () => invoke({ op: 'clear' }),
});
