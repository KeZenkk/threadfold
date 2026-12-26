'use strict';
const { app, dialog } = require('electron');
const requests = [];
const provider = require('node:url').pathToFileURL(require.resolve('../runtime/provider.mjs')).href;
// Observe the real Pi stream boundary without adding any production IPC.
globalThis.capturePreviewRequest = context => requests.push(structuredClone(context));
require('node:module').registerHooks({
  load(url, context, next) {
    if (url !== provider) return next(url, context);
    return { format: 'module', shortCircuit: true, source: `
      import { offlineProvider as real } from './provider.mjs?original';
      export function offlineProvider(prompt) {
        const p = real(prompt);
        return { ...p, stream(model, context, options) {
          globalThis.capturePreviewRequest(context);
          return p.stream(model, context, options);
        } };
      }` };
  }
});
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
    for (const [id, ready] of [['newAgent', '#agentList button'], ['newTopic', '#topicList button']]) {
      await js(`document.getElementById('${id}').click()`);
      for (let i=0;i<100 && !await js(`!!document.querySelector('dialog[open] input')`);i++) await delay(30);
      await js(`(() => { const input=document.querySelector('dialog[open] input');
        input.value='U05'; input.dispatchEvent(new Event('input',{bubbles:true})); input.form.requestSubmit(); })()`);
      for (let i=0;i<100 && !await js(`!!document.querySelector('${ready}')`);i++) await delay(30);
      assert.ok(await js(`!!document.querySelector('${ready}')`));
    }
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
    const second = await mkdtemp(join(root,'next-'));
    await writeFile(join(root,'first.md'),'<b>local</b>');
    await writeFile(join(second,'second.txt'),'second');
    const picks = [root,null,second];
    dialog.showOpenDialog = async () => {
      const path = picks.shift();
      return { canceled:!path, filePaths:path ? [path] : [] };
    };
    async function click(selector, condition) {
      await js(`document.querySelector('${selector}').click()`);
      for (let i=0;i<100;i++) {
        if (await js(condition)) return;
        await delay(25);
      }
      assert.fail(condition + ': ' + await js(`document.querySelector('#workspacePanel').innerText`));
    }
    const pick = () => click('#workspacePickerBtn',`!document.querySelector('#workspacePickerBtn').disabled`);
    const text = `document.querySelector('#workspacePanel pre').textContent`;
    await pick();
    await click('#workspaceFiles button',`${text} === '<b>local</b>'`);
    await pick();
    assert.equal(await js(text),'<b>local</b>');
    assert.equal(await order(),'a.png');
    await js(`(() => { const input=document.querySelector('#messageInput');
      input.value='U05-only'; input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await click('#sendMessageBtn', `document.querySelector('#status').textContent === '就绪'`);
    for (let i=0;i<100 && !requests.length;i++) await delay(30);
    assert.equal(requests.length,1);
    const { messages } = requests[0];
    assert.deepEqual(messages, [
      { role: 'system', content: 'Threadfold offline demo', timestamp: 0 },
      { role: 'user', content: 'U05-only', timestamp: 1 },
    ]);
    assert.doesNotMatch(JSON.stringify(requests), /fold-preview-|first\.md|<b>local|[ab]\.png|data:image|iVBORw0KGgo|next-/i);
    console.log('PASS U05: only typed text reached offline Pi with both previews open');
    await pick();
    assert.equal(await js(text),'');
    assert.equal(await js(`document.querySelector('#workspaceTabs').childElementCount`),0);
    await click('#workspaceFiles button',`${text} === 'second'`);
    await click('#workspaceRevoke',`document.querySelector('#workspacePanel').hidden`);
    assert.equal(await js(text),'');
    console.log('PASS workspace text, cancel, switch and revoke UI');
  } finally {
    dialog.showOpenDialog = original;
    if (win) { const done = once(win,'closed'); win.close(); await done; }
    await rm(root,{recursive:true,force:true});
  }
}).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
