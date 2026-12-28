'use strict';
// Windows offline checks. Run an unchanged copy of the installed Electron
// from a short temporary path without changing the installation or sandbox.
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const repo = path.resolve(__dirname, '..');
const checks = new Map([
  ['fold', 'fold-render-smoke.cjs'], ['probe', 'probe.cjs'], ['smoke', 'smoke.cjs'], ['model', 'model-smoke.cjs'],
  ['render', 'render-check.cjs'], ['preview', 'preview-smoke.cjs'],
  ['vchat', 'vchat.cjs'], ['entry', 'entry-smoke.cjs'],
]);
const { values, positionals } = parseArgs({ options: { shots: { type: 'boolean' } }, allowPositionals: true });
const selected = positionals.length ? positionals : [...checks.keys()];
if (process.platform !== 'win32' || !selected.every(name => checks.has(name)) || new Set(selected).size !== selected.length) {
  throw new Error('Windows: node scripts/desktop-check.cjs [--shots] [' + [...checks.keys()].join(' ') + ']');
}
const base = fs.realpathSync(tmpdir());
const root = fs.mkdtempSync(path.join(base, 'tf-'));
const dist = path.join(root, 'dist');
const electron = path.join(dist, 'electron.exe');
const env = { ...process.env, TEMP: root, TMP: root, TMPDIR: root, ELECTRON_OVERRIDE_DIST_PATH: dist };
delete env.ELECTRON_RUN_AS_NODE;
function run(file, args) {
  const result = spawnSync(file, args, { cwd: repo, env, stdio: 'inherit', timeout: 120000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(args[0] + ' failed (' + (result.signal ?? result.status) + ')');
}
try {
  fs.cpSync(path.join(repo, 'node_modules/electron/dist'), dist, { recursive: true });
  run(electron, ['--version']);
  const shots = [];
  if (values.shots && selected.some(n => n === 'entry' || n === 'vchat' || n === 'fold')) {
    const parent = path.join(repo, '.local-ui-check');
    fs.mkdirSync(parent, { recursive: true });
    shots.push('--shots', fs.mkdtempSync(path.join(parent, 'checks-')));
    console.log('Screenshots', shots[1]);
  }
  for (const name of selected) {
    console.log('Checking', name);
    const script = path.join('scripts', checks.get(name));
    if (name === 'probe') run(electron, [script, '--user-data-dir=' + path.join(root, 'probe')]);
    else if (name === 'vchat') run(process.execPath, [script, '--check', ...shots]);
    else run(process.execPath, [script, ...(name === 'entry' || name === 'fold' ? shots : [])]);
  }
  console.log('PASS', selected.join(', '));
} finally {
  cleanup();
}

function cleanup() {
  if (path.dirname(fs.realpathSync(root)) !== base || fs.lstatSync(root).isSymbolicLink()) throw new Error('Temporary path changed');
  fs.rmSync(root, { recursive: true, maxRetries: 5 });
}
