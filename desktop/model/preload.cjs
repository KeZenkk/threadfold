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
  folder: () => invoke({ op: 'folder' }),
  discover: (baseUrl, key) => invoke({ op: 'discover', baseUrl, key }),
  apply: ({ config, key, remember, ids = [] }) => invoke({ op: 'apply', config, key, remember, ids }),
  note: allow => invoke({ op: allow ? 'allowNote' : 'denyNote' }),
  recall: allow => invoke({ op: allow ? 'allowRecall' : 'denyRecall' }),
  vcp: (port, diary, token) => invoke({ op: 'allowVcp', port, diary, token }),
  forget: () => invoke({ op: 'forget' }),
  offline: () => invoke({ op: 'offline' }),
  clear: () => invoke({ op: 'clear' }),
});
