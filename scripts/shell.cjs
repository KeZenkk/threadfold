'use strict';
const { app } = require('electron');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { access, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { openWindow } = require('../desktop/main.cjs');

app.whenReady().then(async () => {
  const page = join(__dirname, '../desktop/vchat/main.html');
  await access(page);
  const root = await mkdtemp(join(tmpdir(), 'threadfold-shell-'));
  try {
    const win = await openWindow(root);
    const actual = win.webContents.getURL();
    console.log('SHELL:', actual);
    if (actual !== pathToFileURL(page).href) throw new Error('Unexpected shell URL');
    await new Promise(resolve => win.once('closed', resolve));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
app.on('window-all-closed', () => {});
