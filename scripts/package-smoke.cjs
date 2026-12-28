'use strict';
// Called only for package-win.cjs --check. The application directory is a
// disposable copy. Observe the packaged entry using the normal offline smoke.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const base = fs.realpathSync(require('node:os').tmpdir());
module.exports = async function verify(output) {
  assert.equal(path.dirname(output), base);
  assert.match(path.basename(output), /^Threadfold-win-[A-Za-z0-9]{6}$/);
  const app = path.join(output, 'resources/app');
  const child = name => path.join(app, name);
  for (const file of ['main.html', 'fold/main.mjs', 'fold/renderer.mjs', 'modules/renderer/streamManager.js',
    'modules/messageRenderer.js', 'node_modules/css-tree/dist/csstree.esm.js', 'assets/default_avatar.png',
    'vendor/fonts/KaTeX_Main-Regular.woff2', 'assets/font/vcp-ui/material-symbols-outlined.woff2',
    'desktop/model/index.html', 'LICENSE', 'vendor/fontawesome-v6/LICENSE.txt']) {
    assert(fs.statSync(child(file)).size > 0, file);
  }
  for (const file of ['main.js', 'preload.js', 'renderer.js', 'VCPDistributedServer', 'modules/ipc',
    'desktop/vchat/main.html', 'vendor/pyodide.asm.js', 'vendor/LibreHardwareMonitor', 'audio_engine',
    'node_modules/electron', 'scripts', 'test', 'upstream', '.local-ui-check', '.env']) {
    assert(!fs.existsSync(child(file)), file);
  }

  const launch = child('index.cjs');
  assert.equal(require(child('package.json')).main, 'index.cjs');
  // Packaged Electron ignores NODE_OPTIONS=--require. Install the observer
  // beside this throwaway copy only, before its real start() call.
  fs.mkdirSync(child('scripts'));
  fs.copyFileSync(path.join(__dirname, 'entry-smoke.cjs'), child('scripts/entry-smoke.cjs'), fs.constants.COPYFILE_EXCL);
  const entry = fs.readFileSync(launch, 'utf8');
  fs.writeFileSync(launch, "'use strict';\nrequire('./scripts/entry-smoke.cjs');\n" + entry);
  const { openRegistry } = await import(pathToFileURL(child('runtime/registry.mjs')));
  const profile = fs.mkdtempSync(path.join(base, 'threadfold-entry-'));
  try {
    const registry = await openRegistry(profile);
    const agent = await registry.createAgent('星野');
    await registry.createTopic(agent.id, '离线验收');
    const env = { ...process.env, THREADFOLD_TEST_PROFILE: profile, THREADFOLD_TEST_REQUEST: randomUUID() };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    for (const phase of ['send', 'reopen']) {
      execFileSync(path.join(output, 'Threadfold.exe'), ['--user-data-dir=' + profile], {
        cwd: output, stdio: 'inherit', env: { ...env, THREADFOLD_TEST_PHASE: phase }, timeout: 45000,
      });
      assert(fs.statSync(path.join(profile, phase + '.png')).size > 1024);
    }
    console.log('PASS Windows package: offline send, restart and replay');
  } finally {
    assert.equal(path.dirname(fs.realpathSync(profile)), base);
    assert(!fs.lstatSync(profile).isSymbolicLink());
    fs.rmSync(profile, { recursive: true, maxRetries: 5 });
  }
};