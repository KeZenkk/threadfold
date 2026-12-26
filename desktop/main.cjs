'use strict';
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { bridge } = require('../runtime/ipc.cjs');

const openWindow = (root, visible = true) => buildWindow(root, visible, 'index.html');
const openShell = root => buildWindow(root, true, 'vchat/main.html');

async function buildWindow(root, visible, page) {
  const { previewBridge } = await import('../runtime/preview-ipc.mjs');
  const { createSession } = await import('../runtime/session.mjs');
  const { openHistory } = await import('../runtime/history.mjs');
  await require('node:fs/promises').mkdir(root, { recursive: true, mode: 0o700 });
  const { openRegistry } = await import('../runtime/registry.mjs');
  const { registryBridge } = await import('../runtime/registry-ipc.mjs');
  const registry = await openRegistry(root);
  const topics = new Map();
  for (const id of ['one', 'two']) {
    const scope = 'local/' + id;
    const history = await openHistory(join(root, 'local-' + id));
    topics.set(scope, createSession(history, event => link.notify(scope, event)));
  }
  const url = pathToFileURL(join(__dirname, page)).href;
  const win = new BrowserWindow({
    title: 'Threadfold · 折页', width: 880, height: 720, minWidth: 380, minHeight: 460,
    show: false, backgroundColor: '#faf8f1',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webviewTag: false, partition: 'threadfold-offline',
      additionalArguments: ['--threadfold-directory'],
    },
  });
  win.setMenu(null);
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', event => event.preventDefault());
  wc.session.setPermissionCheckHandler(() => false);
  wc.session.setPermissionRequestHandler((_, __, callback) => callback(false));
  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_, callback) => callback({ cancel: true }));
  const link = bridge(ipcMain, wc, url, topics);
  const { topicSessions } = await import('../runtime/topic-sessions.mjs');
  const pool = topicSessions(root, registry, topics, link.notify);
  let draining = false;
  win.on('closed', link.dispose);
  win.on('closed', previewBridge(ipcMain, win, url, dialog));
  win.on('closed', registryBridge(ipcMain, wc, url, pool.directory));
  win.on('close', async event => {
    event.preventDefault();
    if (draining) return;
    draining = true;
    const saved = await pool.close();
    if (!saved.every(Boolean)) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning', message: '尚有未保存的结果。', detail: '可以返回对应话题重试保存，保存成功后可继续聊天。直接退出将丢弃未保存结果。',
        buttons: ['返回重试', '放弃并退出'], defaultId: 0, cancelId: 0,
      });
      if (!response) { pool.resume(); draining = false; return; }
    }
    win.destroy();
  });
  await win.loadURL(url);
  if (visible) win.show();
  return win;
}

module.exports = { openWindow, openShell, start };
function start() {
  if (!app.requestSingleInstanceLock()) app.quit();
  else {
    app.on('window-all-closed', () => app.quit());
    app.whenReady().then(() => openWindow(app.getPath('userData'))).catch(() => {
      dialog.showErrorBox('Threadfold', '无法打开窗口或本地历史。请检查目录权限与 history.json，不会自动重置。');
      app.exit(1);
    });
  }
}
