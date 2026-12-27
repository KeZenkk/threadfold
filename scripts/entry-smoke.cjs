'use strict';
// Start the actual package twice. Observe it locally without replacing the
// production entry point, IPC handlers or onBeforeRequest filter.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const repo = path.resolve(__dirname, '..');
const prefix = 'threadfold-entry-';

async function launch() {
  const { shots } = require('node:util').parseArgs({ options: { shots: { type: 'string' } } }).values;
  if (shots !== undefined) assert.ok(shots && fs.statSync(shots).isDirectory(), '--shots needs an existing directory');
  const base = fs.realpathSync(tmpdir());
  const profile = fs.mkdtempSync(path.join(base, prefix));
  const requestId = randomUUID();
  try {
    const { openRegistry } = await import('../runtime/registry.mjs');
    const registry = await openRegistry(profile);
    const agent = await registry.createAgent('星野');
    await registry.createTopic(agent.id, '离线验收');
    const env = { ...process.env, NODE_OPTIONS: '--require=./scripts/entry-smoke.cjs',
      npm_config_offline: 'true', npm_config_update_notifier: 'false',
      npm_config_userconfig: path.join(profile, 'empty.npmrc'), npm_config_cache: path.join(profile, 'npm'),
      THREADFOLD_TEST_PROFILE: profile, THREADFOLD_TEST_REQUEST: requestId };
    delete env.ELECTRON_RUN_AS_NODE;
    const windows = process.platform === 'win32';
    const cli = windows ? [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')] : [];
    const args = [...cli, 'start', '--', '--user-data-dir=' + profile];
    for (const phase of ['send', 'reopen']) {
      const result = spawnSync(windows ? process.execPath : 'npm', args, { cwd: repo, stdio: 'inherit',
        env: { ...env, THREADFOLD_TEST_PHASE: phase }, timeout: 45000 });
      if (result.error) throw result.error;
      assert.equal(result.status, 0);
      const image = path.join(profile, phase + '.png');
      assert.ok(fs.statSync(image).size > 1024, 'entry did not capture the window');
      if (shots) fs.copyFileSync(image, path.join(shots, 'entry-' + phase + '.png'), fs.constants.COPYFILE_EXCL);
    }
  } finally {
    assert.equal(path.dirname(fs.realpathSync(profile)), base);
    assert.ok(path.basename(profile).startsWith(prefix) && !fs.lstatSync(profile).isSymbolicLink());
    fs.rmSync(profile, { recursive: true, maxRetries: 5 });
  }
}

async function exercise(win, profile, phase) {
  const wc = win.webContents;
  const js = source => wc.executeJavaScript(source);
  const page = pathToFileURL(path.join(repo, 'desktop/vchat/main.html')).href;
  assert.equal(wc.getURL(), page);
  assert.deepEqual(await js('[typeof require, typeof process, typeof electronAPI]'), Array(3).fill('undefined'));
  assert.deepEqual(await js("fold.snapshot('local/one')"), { error: 'INVALID' });
  async function waitForIdle(condition) {
    for (let i = 0; i < 200; i++) {
      if (await js('document.getElementById("status").dataset.phase === "idle" && ' + condition)) return;
      await delay(40);
    }
    assert.fail('Window did not reach the expected idle state');
  }
  await waitForIdle('!messageInput.disabled');
  const [agent] = await js('foldRegistry.listAgents()');
  const [topic] = await js('foldRegistry.listTopics(' + JSON.stringify(agent.id) + ')');
  assert.equal(topic.name, '离线验收');
  const args = JSON.stringify([topic.scope, process.env.THREADFOLD_TEST_REQUEST, 0, '请确认本地对话。']);
  const invoke = 'fold.send(...' + args + ')';
  const [first, second] = await js('Promise.all([' + invoke + ',' + invoke + '])');
  assert.ok(first.runId, first.error);
  assert.deepEqual(first, second);
  if (phase === 'reopen') assert.equal(first.status, 'completed');
  const answer = '离线回声 · 请确认本地对话。';
  await waitForIdle('chatMessages.textContent.includes(' + JSON.stringify(answer) + ')');
  assert.equal(await js('chatMessages.textContent.split(' + JSON.stringify(answer) + ').length'), 2);
  const snapshot = await js('fold.snapshot(' + JSON.stringify(topic.scope) + ')');
  assert.equal(snapshot.revision, 2);
  assert.equal(snapshot.turns.length, 1);
  assert.equal(snapshot.turns[0].assistant, answer);
  assert.equal(snapshot.turns[0].runId, first.runId);
  await js('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))');
  const image = await wc.capturePage();
  assert.ok(!image.isEmpty());
  fs.writeFileSync(path.join(profile, phase + '.png'), image.toPNG(), { flag: 'wx' });
  console.log(phase, page, image.getSize(), 'IPC registry / snapshot / duplicate send / replay OK');
}

async function observe() {
  const { app } = require('electron');
  const profile = process.env.THREADFOLD_TEST_PROFILE;
  const phase = process.env.THREADFOLD_TEST_PHASE;
  assert.equal(path.dirname(profile), fs.realpathSync(tmpdir()));
  assert.ok(path.basename(profile).startsWith(prefix) && ['send', 'reopen'].includes(phase));
  assert.equal(app.getPath('userData'), profile);
  const fail = error => { console.error(error); app.exit(1); };
  setTimeout(() => fail(Error('entry smoke timeout')), 25000).unref();
  const schemes = new Map();
  const record = ({ url }) => {
    const scheme = new URL(url).protocol;
    schemes.set(scheme, (schemes.get(scheme) ?? 0) + 1);
  };
  app.on('session-created', session => {
    session.webRequest.onCompleted(record);
    session.webRequest.onErrorOccurred(record);
  });
  for (const name of ['undici:request:create', 'http.client.request.start']) {
    require('node:diagnostics_channel').subscribe(name, () => fail(Error('unexpected HTTP request')));
  }
  app.once('browser-window-created', (_, win) => {
    win.once('show', async () => {
      try {
        await exercise(win, profile, phase);
        console.log('Observed request schemes', Object.fromEntries(schemes));
        assert.ok(schemes.get('file:') > 0);
        for (const scheme of schemes.keys()) assert.ok(['file:', 'data:', 'blob:'].includes(scheme));
        win.close();
      } catch (error) { fail(error); }
    });
  });
}

if (require.main === module && !process.versions.electron) launch();
else if (process.versions.electron && process.env.THREADFOLD_TEST_PROFILE) {
  process.nextTick(() => {
    if (process.type === 'browser') observe().catch(error => { console.error(error); process.exit(1); });
  });
}
