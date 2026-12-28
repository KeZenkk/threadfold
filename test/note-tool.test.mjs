import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pickNote } from '../desktop/note-tool.mjs';

test('note: reject ambiguous picks, invalid files and cancelled pick, no second prompt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fold-note-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const id = new AbortController().signal;
  const file = join(root, 'note.txt');
  const other = join(root, 'other.js');
  await writeFile(other, 'example');
  let paths = [file];
  const dialog = {showOpenDialog:async()=>({filePaths:paths}), showMessageBox:()=>assert.fail('unexpected confirmation')};
  const run = (signal = id) => pickNote(null, dialog, signal, 'tools');
  for (const text of ['  ', 'x'.repeat(65537)]) {
    await writeFile(file, text);
    await assert.rejects(run(), /UNAVAILABLE/);
  }
  paths = [other];
  await assert.rejects(run(), /UNAVAILABLE/);
  paths = [file, other];
  await run();
  paths = [file];
  await writeFile(file, 'x'.repeat(65536));
  const pending = new AbortController();
  const pick = dialog.showOpenDialog;
  dialog.showOpenDialog = async () => { pending.abort(); return {filePaths: paths}; };
  assert.equal(await run(pending.signal), undefined);
  assert.ok(pending.signal.aborted);
  dialog.showOpenDialog = pick;
  const { reader } = await run();
  await writeFile(file, 'changed');
  assert.equal(reader.read({}, id), 'x'.repeat(65536));
  assert.throws(() => reader.read({ path: 'other' }, id), /INVALID/);
});
