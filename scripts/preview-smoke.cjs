'use strict';
if (!process.versions.electron) return require('./run-smoke.cjs')(__filename);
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
const { openWindow } = require('../desktop/main.cjs');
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
    win = await openWindow(root);
    const js = code => win.webContents.executeJavaScript(code);
    for (const [id, ready] of [['createAgent', '#agentList button'], ['createTopic', '#topicList button']]) {
      await js(`document.getElementById('${id}').click()`);
      for (let i=0;i<100 && !await js(`!!document.querySelector('dialog[open] input')`);i++) await delay(30);
      await js(`(() => { const input=document.querySelector('dialog[open] input');
        input.value='U05'; input.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('saveEntry').click(); })()`);
      for (let i=0;i<100 && !await js(`!!document.querySelector('${ready}')`);i++) await delay(30);
      assert.ok(await js(`!!document.querySelector('${ready}')`));
    }
    const order = () => js(`Array.from(document.querySelectorAll('#attachmentPreviewArea figcaption'), i => i.title).join(',')`);
    for (const expected of ['a.png','a.png,b.png']) {
      await js(`document.querySelector('#pickImage').click()`);
      for (let n=0; n<100 && await js(`document.querySelector('#pickImage').disabled`); n++) await delay(30);
      assert.equal(await order(), expected, await js(`document.querySelector('#previewStatus').textContent`));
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
      assert.fail(condition + ': ' + await js(`document.querySelector('#vcpSidePane').innerText`));
    }
    const pick = () => click('#workspacePickerBtn',`!document.querySelector('#workspacePickerBtn').disabled`);
    const text = `document.querySelector('#vcpSidePane pre').textContent`;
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
    assert.equal(await js(`document.querySelector('.side-pane-tabs').childElementCount`),0);
    await click('#workspaceFiles button',`${text} === 'second'`);
    await click('#hideInspector',`document.querySelector('#vcpSidePane').hidden`);
    await click('#toggleInspector',`!document.querySelector('#vcpSidePane').hidden`);
    assert.equal(await js(text), 'second', '收起不可清空或撤权');
    assert.equal(await order(), 'a.png');
    await click('#closeSidePaneBtn',`document.querySelector('#vcpSidePane').hidden`);
    assert.equal(await js(text),'');
    console.log('PASS workspace text, cancel, switch and revoke UI');

    const raw = '**甲** `x` $x$ <b>乙</b> 🙂\n<script>window.bad=1</script> ![x](https://example.invalid/x) <<<[TOOL_REQUEST]>>>';
    async function send(value, count) {
      await js(`(() => { const input=document.querySelector('#messageInput');
        input.value=${JSON.stringify(value)}; input.dispatchEvent(new Event('input',{bubbles:true}));
        document.querySelector('#sendMessageBtn').click(); })()`);
      for (let i=0;i<500;i++) {
        if (requests.length === count && await js(`document.querySelector('#status').textContent === '就绪'`)) return;
        await delay(30);
      }
      assert.fail('send did not settle: ' + count);
    }
    await send(raw, 2);
    assert.equal(await js('window.bad'), undefined);
    const closed = once(win,'closed'); win.close(); await closed;
    win = await openWindow(root);
    for (let i=0;i<100 && !await js(`document.querySelector('#status').textContent === '就绪'`);i++) await delay(30);
    await send('next', 3);
    assert.equal(await js('window.bad'), undefined);
    assert.deepEqual(requests[2].messages.slice(-3).map(m => [m.role,m.content]), [
      ['user',raw], ['assistant', [{ type: 'text', text: '离线回声 · ' + raw }]], ['user','next'],
    ]);
    console.log('PASS U04: original rich text survives restart into Pi request');
  } finally {
    dialog.showOpenDialog = original;
    if (win) { const done = once(win,'closed'); win.close(); await done; }
    await rm(root,{recursive:true,force:true});
  }
}).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
