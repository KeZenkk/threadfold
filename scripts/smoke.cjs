'use strict';
const { app } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { openWindow } = require('../desktop/main.cjs');

app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('smoke timeout'); app.exit(1); }, 45000);
async function exercise(root) {
  let win = await openWindow(root, false);
  const js = source => win.webContents.executeJavaScript(source);
  const wait = async condition => {
    for (let i = 0; i < 160; i++) {
      if (await js(condition)) return;
      await delay(50);
    }
    throw new Error('timeout: ' + condition + ' / ' + await js('document.getElementById("status").textContent'));
  };
  const close = async () => {
    const done = once(win, 'closed');
    win.close();
    await done;
  };
  const switchTo = id => js(`document.querySelector('select').value = 'local/${id}'; document.querySelector('select').dispatchEvent(new Event('change'))`);
  const type = text => js(`document.querySelector('textarea').value = ${JSON.stringify(text)}; document.querySelector('textarea').dispatchEvent(new Event('input'))`);
  const click = id => js(`document.getElementById('${id}').click()`);
  const ready = `document.getElementById('status').textContent === '就绪'`;
  const running = `!document.querySelector('#stop').hidden && document.querySelector('#live').textContent.length > 0`;
  await wait(ready);
  assert.equal(await js('typeof require'), 'undefined');
  assert.equal(await js('typeof process'), 'undefined');
  assert.equal(await js(`window.fold.snapshot('../other').then(r => r.error)`), 'INVALID');
  const [a,b,x,y] = await js(`(async () => {
    const r = window.foldRegistry;
    const a = await r.createAgent('A'), b = await r.createAgent('B');
    return [a,b,await r.createTopic(a.id,'same'),await r.createTopic(b.id,'same')];
  })()`);
  const select = (agent, topic) => js(`foldRegistry.select('${agent.id}','${topic.id}')`);
  assert.equal((await select(b,x)).error, 'FORBIDDEN');
  assert.equal((await select(a,x)).scope, x.scope);
  assert.equal((await select(b,y)).scope, y.scope);
  assert.notEqual(x.scope, y.scope);
  await js(`foldRegistry.renameTopic('${a.id}','${x.id}','renamed')`);
  await js(`fold.send('${x.scope}',crypto.randomUUID(),0,'registry')`);
  await wait(`fold.snapshot('${x.scope}').then(s => s.turns?.[0]?.assistant === '离线回声 · registry')`);
  await type('长'.repeat(160));
  await click('send');
  await wait(running);
  await type('保留草稿');
  await click('send');
  assert.equal(await js(`window.fold.send('local/one',crypto.randomUUID(),1,'busy').then(r => r.error)`), 'BUSY');
  await switchTo('two');
  await wait(ready);
  assert.equal(await js(`document.querySelectorAll('#log p').length`), 0);
  await type('<b>第二页</b>');
  await click('send');
  await wait(`document.querySelector('.user') !== null`);
  await switchTo('one');
  await wait(running);
  assert.equal(await js(`document.querySelector('textarea').value`), '保留草稿');
  await click('stop');
  await wait(`document.querySelector('.note')?.textContent === '已停止'`);
  await switchTo('two');
  await wait(`document.querySelector('.assistant')?.textContent === '离线回声 · <b>第二页</b>'`);
  assert.equal(await js(`document.querySelectorAll('#log b').length`), 0);
  await close();
  win = await openWindow(root, false);
  assert.equal((await select(a,x)).name, 'renamed');
  assert.equal((await select(b,y)).name, 'same');
  assert.equal((await js(`fold.snapshot('${x.scope}')`)).turns[0].assistant, '离线回声 · registry');
  assert.equal((await js(`fold.snapshot('${y.scope}')`)).turns.length, 0);
  console.log('PASS registered scopes / ownership / rename / isolated history after reopen');
  await wait(`document.querySelector('.note')?.textContent === '已停止'`);
  assert.equal(await js(`document.querySelectorAll('.assistant').length`), 0);
  await switchTo('two');
  await wait(`document.querySelectorAll('.assistant').length === 1`);
  assert.equal(await js(`document.querySelectorAll('.user').length`), 1);
  await close();
  console.log('PASS Electron sandbox / IPC / two scopes / stream / draft / stop / reopen');
}
app.whenReady().then(async () => {
  const root = await mkdtemp(join(tmpdir(), 'threadfold-'));
  try { await exercise(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}).then(() => { clearTimeout(deadline); app.exit(0); }, error => {
  console.error(error);
  app.exit(1);
});
