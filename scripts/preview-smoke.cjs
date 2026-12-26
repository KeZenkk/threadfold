'use strict';
const { app, dialog } = require('electron');
const { openShell } = require('../desktop/main.cjs');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
app.on('window-all-closed', () => {});
setTimeout(() => app.exit(1), 30000);
app.whenReady().then(async () => {
  const root = await mkdtemp(join(tmpdir(), 'fold-preview-'));
  const original = dialog.showOpenDialog;
  let win;
  try {
    const files = ['a.png','b.png'].map(name => join(root,name));
    for (const file of files) await writeFile(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[files.shift()] });
    win = await openShell(root);
    const js = code => win.webContents.executeJavaScript(code);
    const order = () => js(`Array.from(document.querySelectorAll('#attachmentPreviewArea img'), i => i.alt).join(',')`);
    for (const expected of ['a.png','a.png,b.png']) {
      await js(`document.querySelector('#pickLocalImage').click()`);
      for (let n=0; n<100 && await js(`document.querySelector('#pickLocalImage').disabled`); n++) await delay(30);
      assert.equal(await order(), expected, await js(`document.querySelector('#localPreview output').textContent`));
    }
    await js(`document.querySelector('#attachmentPreviewArea button:nth-of-type(2)').click()`);
    assert.equal(await order(),'b.png,a.png');
    await js(`document.querySelector('#attachmentPreviewArea button:nth-of-type(3)').click()`);
    for (let n=0; n<100 && await order() !== 'a.png'; n++) await delay(30);
    assert.equal(await order(),'a.png');
    console.log('PASS local PNG decode, reorder and removal');
  } finally {
    dialog.showOpenDialog = original;
    if (win) { const done = once(win,'closed'); win.close(); await done; }
    await rm(root,{recursive:true,force:true});
  }
}).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
