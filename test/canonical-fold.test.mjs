import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';

const root = resolve(import.meta.dirname, '..');
const overlay = resolve(root, 'previews/vchat-full');
test('Fold and its desktop dependencies have one complete, byte-exact source', () => {
  const {changes} = JSON.parse(readFileSync(resolve(overlay, 'manifest.json'), 'utf8'));
  for (const old of ['runtime', 'desktop']) assert.ok(!existsSync(resolve(root, old)), old);
  for (const dir of ['modules/fold', 'extension-center', 'modules/services/winHistory']) {
    assert.ok(!existsSync(resolve(overlay, 'files', dir)), dir);
    const expected = new Map(changes.filter(x => x.path.startsWith(dir + '/')).map(x => [x.path, x.sha256]));
    function visit(path) {
      for (const entry of readdirSync(resolve(root, path), {withFileTypes:true})) {
        const name = path + '/' + entry.name;
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules' && name !== 'modules/services/winHistory/build') visit(name);
        } else {
          assert.equal(createHash('sha256').update(readFileSync(resolve(root, name))).digest('hex'), expected.get(name), name);
          expected.delete(name);
        }
      }
    }
    visit(dir);
    assert.deepEqual([...expected.keys()], []);
  }
});
