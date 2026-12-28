'use strict';
// Assemble an unsigned Windows directory for local QA, without an installer.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { packages } = require('../package-lock.json');
const pkg = require('../package.json');
const repo = path.resolve(__dirname, '..');
assert.equal(process.platform, 'win32');
const electron = path.join(repo, 'node_modules/electron/dist');
assert.equal(fs.readFileSync(path.join(electron, 'version'), 'utf8').trim(), pkg.devDependencies.electron);
const { parse: parseJS } = require('acorn');
const { parse: parseHTML } = require('parse5');
const css = require('css-tree');
const cssTree = 'node_modules/css-tree/dist/csstree.esm.js';

// Start at the two real windows. Include preloads and assets selected at runtime
// explicitly. Never recursively copy the upstream backend, fixtures or media.
function appFiles() {
  const files = new Set([
    pkg.main, 'main.html', 'desktop/preload.cjs', 'desktop/model/index.html', 'desktop/model/preload.cjs',
    'assets/default_avatar.png', 'assets/default_user_avatar.png', 'LICENSE',
    'vendor/fontawesome-v6/LICENSE.txt', 'assets/font/vcp-ui/Material-Symbols-LICENSE',
    'assets/font/vcp-ui/Noto-Sans-SC-LICENSE', 'desktop/vchat/SOURCES.md', 'desktop/vchat/render/SOURCES.md',
    'desktop/vchat/workspace/SOURCES.md', 'desktop/vchat/render/vendor/marked.LICENSE',
    'desktop/vchat/render/vendor/highlight.js.LICENSE', 'desktop/vchat/render/vendor/katex.LICENSE',
  ]);
  for (const file of files) {
    assert(/^(?:index\.cjs|main\.html|style\.css|LICENSE|(?:assets|desktop|fold|modules|runtime|styles|vendor)\/)/.test(file), file);
    const src = path.join(repo, file);
    assert(!file.includes('\\') && !file.includes(':'), file);
    assert.equal(fs.realpathSync(src), src, file);
    assert(fs.statSync(src).isFile(), file);
    const read = () => fs.readFileSync(src, 'utf8');
    function add(value) {
      if (!value || /^(?:#|data:)/.test(value)) return;
      const name = path.posix.join(path.posix.dirname(file), value);
      if (name === cssTree) return; // Supplied by the locked production dependency.
      // Chromium uses the bundled WOFF2 face. Upstream omits legacy fallbacks.
      if (/^vendor\/(?:fonts|fontawesome-v6)\/.*\.(?:woff|ttf)$/.test(name)) return;
      files.add(name);
    }
    if (file.endsWith('.html')) {
      function visit(node) {
        for (const { name, value } of node.attrs || []) {
          if (name === 'src' || (node.tagName === 'link' && name === 'href')) add(value);
        }
        node.childNodes?.forEach(visit);
      }
      visit(parseHTML(read()));
    } else if (file.endsWith('.css')) {
      css.walk(css.parse(read(), { parseCustomProperty: true }), node => {
        if (node.type === 'Url') add(node.value);
        if (node.type === 'Atrule' && node.name === 'import' && node.prelude?.children.first?.type === 'String') {
          add(node.prelude.children.first.value);
        }
      });
    } else if (/\.[cm]?js$/.test(file) && !file.startsWith('vendor/')) {
      function visit(node) {
        if (!node || typeof node !== 'object') return;
        const spec = node.type === 'CallExpression' && node.callee.name === 'require'
          ? node.arguments[0] : node.source;
        if (typeof spec?.value === 'string' && spec.value.startsWith('.')) add(spec.value);
        if (node.type === 'ImportExpression') assert.equal(spec?.type, 'Literal', file);
        for (const child of Object.values(node)) visit(child);
      }
      visit(parseJS(read(), { ecmaVersion: 'latest', sourceType: file.endsWith('.cjs') ? 'script' : 'module' }));
    }
  }
  return files;
}
const files = appFiles();
assert(files.has('fold/renderer.mjs') && files.has('modules/messageRenderer.js'));
const check = process.argv[2] === '--check';
assert(process.argv.length === (check ? 3 : 2), 'usage: node scripts/package-win.cjs [--check]');
const parent = check ? fs.realpathSync(require('node:os').tmpdir()) : path.join(repo, 'dist');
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
async function assemble() {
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
  assert(fs.statSync(path.join(app, cssTree)).isFile(), cssTree);
  fs.writeFileSync(path.join(output, 'VCPChat.txt'), [
    'Threadfold adapts VCPChat by lioensky and contributors (CC BY-NC-SA 4.0).',
    'https://github.com/lioensky/VCPChat/tree/41464eb6f93c362f196367b6f45b69873e896d40',
    'Modified main window and rendering integration for the Threadfold runtime.',
    'See resources/app/LICENSE, desktop/vchat/SOURCES.md and the included third-party notices.',
    '',
  ].join('\n'));
  console.log(output, { files: files.size, packages: licenses.length,
    review: licenses.filter(row => row.endsWith('review required')).length });
  if (check) await require('./package-smoke.cjs')(output);
}

assemble().finally(() => {
  if (!check) return;
  assert.equal(path.dirname(fs.realpathSync(output)), parent);
  assert(!fs.lstatSync(output).isSymbolicLink());
  fs.rmSync(output, { recursive: true, maxRetries: 5 });
}).catch(error => { console.error(error); process.exitCode = 1; });
