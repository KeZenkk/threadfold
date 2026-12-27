'use strict';
// Assemble an unsigned Windows directory for local QA, without an installer.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { packages } = require('../package-lock.json');
const pkg = require('../package.json');
const repo = path.resolve(__dirname, '..');
assert.equal(process.platform, 'win32');
const electron = path.join(repo, 'node_modules/electron/dist');
assert.equal(fs.readFileSync(path.join(electron, 'version'), 'utf8').trim(), pkg.devDependencies.electron);
const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
  'desktop', 'runtime', 'index.cjs'], { cwd: repo, encoding: 'utf8' }).split('\0').filter(Boolean);
for (const file of files) assert(/\.(?:[cm]?js|css|html|png|svg|woff2?|ttf|md|LICENSE)$|-LICENSE$/.test(file), file);
assert(files.includes(pkg.main) && files.includes('desktop/vchat/main.html'));
const parent = path.join(repo, 'dist');
fs.mkdirSync(parent, { recursive: true });
const output = fs.mkdtempSync(path.join(parent, 'Threadfold-win-'));
const app = path.join(output, 'resources/app');
const licenses = [];
function copy(from, to) {
  fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false, filter(file) {
    const name = path.basename(file);
    if (name === 'node_modules' || name === '.bin' || name === 'default_app.asar') return false;
    assert(!fs.lstatSync(file).isSymbolicLink(), 'Unexpected symlink: ' + file);
    return true;
  } });
}
for (const item of fs.readdirSync(electron)) copy(path.join(electron, item), path.join(output, item));
for (const file of files) copy(path.join(repo, file), path.join(app, file));
const { name, version, main, type, dependencies } = pkg;
fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name, version, main, type, dependencies }, null, 2));
for (const [dir, dep] of Object.entries(packages)) {
  if (!dir || dep.dev) continue;
  assert(/^node_modules\//.test(dir) && !dir.includes('..') && !dir.includes('\\'));
  const source = path.join(repo, dir);
  const info = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  assert.equal(info.version, dep.version, dir);
  copy(source, path.join(app, dir));
  const notice = fs.readdirSync(source).filter(f => /^(licen[cs]e|notice|copying)/i.test(f));
  licenses.push([info.name, dep.version, dep.license, dir, notice.join(', ') || 'review required'].join('\t'));
}
fs.writeFileSync(path.join(output, 'dependencies.tsv'), ['package\tversion\tlicense\tpath in resources/app\tnotices', ...licenses, ''].join('\n'));
fs.renameSync(path.join(output, 'electron.exe'), path.join(output, 'Threadfold.exe'));
console.log(output, { files: files.length, packages: licenses.length,
  review: licenses.filter(row => row.endsWith('review required')).length });
