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
  discover: (baseUrl, key) => invoke({ op: 'discover', baseUrl, key }),
  cancelDiscovery: () => invoke({ op: 'cancelDiscovery' }),
  close: () => invoke({ op: 'close' }),
  folder: () => invoke({ op: 'folder' }),
  note: allow => invoke({ op: allow ? 'allowNote' : 'denyNote' }),
  recall: allow => invoke({ op: allow ? 'allowRecall' : 'denyRecall' }),
  vcp: (port, diary, token) => invoke({ op: 'allowVcp', port, diary, token }),
  forget: () => invoke({ op: 'forget' }),
  forgetKey: baseUrl => invoke({ op: 'forgetKey', baseUrl }),
  removeProvider: baseUrl => invoke({ op: 'removeProvider', baseUrl }),
  files: () => invoke({ op: 'files' }),
  references: baseUrl => invoke({ op: 'references', baseUrl }),
  resetFiles: () => invoke({ op: 'resetFiles' }),
  apply: ({ config, models, key, system, remember, rememberKey, suggestTitle, retrieval = false, search = false }) =>
    invoke(models === undefined
      ? { op: 'apply', config, key, system, remember, rememberKey, suggestTitle, retrieval, search }
      : { op: 'apply', config, models, key, system, remember, rememberKey, suggestTitle, retrieval, search }),
  offline: () => invoke({ op: 'offline' }),
  clear: () => invoke({ op: 'clear' }),
  braveStatus: () => invoke({ op: 'braveStatus' }),
  setBraveKey: (key, persist = true) => invoke({ op: 'setBraveKey', key, persist: Boolean(persist) }),
  clearBraveKey: () => invoke({ op: 'clearBraveKey' }),
});
