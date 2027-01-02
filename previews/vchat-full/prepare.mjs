// Reconstruct a review checkout from local Git objects. Never operate in the source checkout.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {pathToFileURL} from 'node:url';

const [source, output] = process.argv.slice(2);
assert(source && output && process.argv.length === 4, 'Usage: node prepare.mjs <local VCPChat repo> <new directory>');
const base = '41464eb6f93c362f196367b6f45b69873e896d40';
const dir = import.meta.dirname;
const target = resolve(output);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
    '-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', ...args], {cwd, env, encoding:'utf8'}).trim();
}
const repository = realpathSync(source);
assert.equal(git(repository, 'rev-parse', '--verify', `${base}^{commit}`), base);
const entries = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
assert.equal(entries.vcpchat, base);
assert.equal(entries.changes.length, 386);
assert.equal(Array.isArray(entries.removed) && entries.removed.length, 3405);
const sha = data => createHash('sha256').update(data).digest('hex');
const patch = join(dir, 'host.patch');
assert.equal(sha(readFileSync(patch)), entries.patchSha256);
for (const rel of entries.removed) {
  assert(!rel.startsWith('/') && !rel.includes('..') && !rel.includes('\\'), rel);
}
const added = new Map();
for (const {path, baseBlob, sha256} of entries.changes) {
  assert(path.split('/').every(part => /^[\w-][\w.-]*$/.test(part)), path);
  if (baseBlob) {
    assert.equal(git(repository, 'rev-parse', `${base}:${path}`), baseBlob, path);
  } else {
    // Read the canonical Fold tree without copying it into the overlay.
    const file = path.startsWith('modules/fold/') || path.startsWith('extension-center/') || path.startsWith('modules/services/winHistory/')
      ? resolve(dir, '../..', path)
      : join(dir, 'files', path);
    assert(lstatSync(file).isFile());
    const data = readFileSync(file);
    assert.equal(sha(data), sha256, path);
    added.set(path, data);
  }
}
assert.equal(added.size, 221);
// mkdir without recursive or force: an existing path (even empty) must not be reused.
mkdirSync(target);
const run = (...args) => git(target, ...args);
run('init', '--quiet', '--object-format=sha1');
assert.equal(realpathSync(run('rev-parse', '--show-toplevel')), realpathSync(target));
run('config', 'core.autocrlf', 'false');
run('fetch', '--quiet', '--no-tags', '--depth=1', pathToFileURL(repository).href, base);
run('checkout', '--quiet', '--detach', base);
for (let i = 0; i < entries.removed.length; i += 200) {
  run('rm', '--quiet', '-f', '--', ...entries.removed.slice(i, i + 200));
}
for (const rel of entries.removed) {
  assert(!existsSync(join(target, rel)), rel);
}
run('apply', '--index', '--check', patch);
run('apply', '--index', patch);
for (const [path, data] of added) {
  const file = join(target, path);
  mkdirSync(dirname(file), {recursive:true});
  assert(!relative(realpathSync(target), realpathSync(dirname(file))).startsWith('..' + sep));
  writeFileSync(file, data, {flag:'wx'});
}
run('add', '--force', '--', ...added.keys());
for (const {path, sha256} of entries.changes) {
  assert.equal(sha(readFileSync(join(target, path))), sha256, path);
}
run('-c', 'core.whitespace=cr-at-eol', 'diff', '--cached', '--diff-filter=M', '--check');
assert.equal(run('write-tree'), entries.tree);
console.log(`VCPChat ${base} - ${entries.removed.length} removed + ${entries.changes.length} verified paths; ${ 2202 } files; tree ${entries.tree}`);
console.log('Temporary review checkout only. Changes are staged; no application or install script has run.');
