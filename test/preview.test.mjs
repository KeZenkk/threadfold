import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createPreview } from '../runtime/preview.mjs';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const MAX_TEXT_BYTES = 256 * 1024;

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fold-preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function assertSync(value, label) {
  assert.notEqual(typeof value?.then, 'function', `${label} must be synchronous`);
}

function assertHandle(entry, expectedName, rawPath) {
  assert.deepEqual(Object.keys(entry).sort(), ['handle', 'name']);
  assert.equal(typeof entry.handle, 'string');
  assert.ok(entry.handle.length > 0);
  if (rawPath) assert.notEqual(entry.handle, rawPath);
  assert.equal(entry.name, expectedName);
}

test('image preview returns dataUrl, rejects fake images, raw paths, revoke and clear', async t => {
  const dir = await sandbox(t);
  const realPng = join(dir, 'real.png');
  const fakePng = join(dir, 'fake.png');
  await writeFile(realPng, TINY_PNG);
  await writeFile(fakePng, 'not a real png');

  const preview = createPreview();
  const img = await preview.grantImage(realPng);
  assertHandle(img, 'real.png', realPng);

  const result = await preview.read(img.handle);
  assert.deepEqual(Object.keys(result), ['dataUrl']);
  assert.ok(result.dataUrl.startsWith('data:image/png;base64,'));
  assert.deepEqual(
    Buffer.from(result.dataUrl.slice('data:image/png;base64,'.length), 'base64'),
    TINY_PNG,
  );

  await assert.rejects(() => preview.read(realPng));
  await assert.rejects(async () => {
    const fake = await preview.grantImage(fakePng);
    await preview.read(fake.handle);
  });

  assertSync(preview.revoke(img.handle), 'revoke');
  await assert.rejects(() => preview.read(img.handle));

  const img2 = await preview.grantImage(realPng);
  assertHandle(img2, 'real.png', realPng);
  assertSync(preview.clear(), 'clear');
  await assert.rejects(() => preview.read(img2.handle));
});

test('workspace lists only top-level regular txt/md files, reads text and rejects >256KiB', async t => {
  const dir = await sandbox(t);
  const ws = join(dir, 'ws');
  const sub = join(ws, 'sub');
  await mkdir(sub, { recursive: true });
  await writeFile(join(ws, 'note.txt'), 'hello preview');
  await writeFile(join(ws, 'README.md'), '# title');
  await writeFile(join(ws, 'exact.txt'), 'b'.repeat(MAX_TEXT_BYTES));
  await writeFile(join(ws, 'big.txt'), 'a'.repeat(MAX_TEXT_BYTES + 1));
  await writeFile(join(ws, 'ignore.js'), 'export const x = 1;');
  await writeFile(join(ws, 'ignore.png'), TINY_PNG);
  await writeFile(join(sub, 'nested.txt'), 'nested');

  const preview = createPreview();
  const root = await preview.grantWorkspace(ws);
  assertHandle(root, basename(ws), ws);

  const entries = await preview.list(root.handle);
  const names = entries.map(entry => entry.name).sort();
  assert.deepEqual(names, ['README.md', 'big.txt', 'exact.txt', 'note.txt']);
  for (const entry of entries) {
    assertHandle(entry, entry.name, join(ws, entry.name));
  }

  const byName = new Map(entries.map(entry => [entry.name, entry.handle]));
  assert.deepEqual(await preview.read(byName.get('note.txt')), { text: 'hello preview' });
  assert.deepEqual(await preview.read(byName.get('README.md')), { text: '# title' });
  assert.deepEqual(await preview.read(byName.get('exact.txt')), { text: 'b'.repeat(MAX_TEXT_BYTES) });
  await assert.rejects(() => preview.read(byName.get('big.txt')));

  await assert.rejects(() => preview.list(ws));
  await assert.rejects(() => preview.read(join(ws, 'note.txt')));
});

test('switching workspace root, revoking and clearing invalidate old root and child handles', async t => {
  const dir = await sandbox(t);
  const wsA = join(dir, 'ws-a');
  const wsB = join(dir, 'ws-b');
  const pic = join(dir, 'pic.png');
  await mkdir(wsA);
  await mkdir(wsB);
  await writeFile(join(wsA, 'a.txt'), 'from a');
  await writeFile(join(wsB, 'b.txt'), 'from b');
  await writeFile(pic, TINY_PNG);

  const preview = createPreview();
  const rootA = await preview.grantWorkspace(wsA);
  const [entryA] = await preview.list(rootA.handle);
  assert.deepEqual(await preview.read(entryA.handle), { text: 'from a' });

  const rootB = await preview.grantWorkspace(wsB);
  await assert.rejects(() => preview.list(rootA.handle));
  await assert.rejects(() => preview.read(entryA.handle));

  const [entryB] = await preview.list(rootB.handle);
  assert.deepEqual(await preview.read(entryB.handle), { text: 'from b' });

  assertSync(preview.revoke(rootB.handle), 'revoke');
  await assert.rejects(() => preview.list(rootB.handle));
  await assert.rejects(() => preview.read(entryB.handle));

  const rootA2 = await preview.grantWorkspace(wsA);
  const [entryA2] = await preview.list(rootA2.handle);
  const img = await preview.grantImage(pic);
  assertSync(preview.clear(), 'clear');
  await assert.rejects(() => preview.list(rootA2.handle));
  await assert.rejects(() => preview.read(entryA2.handle));
  await assert.rejects(() => preview.read(img.handle));
});

test('workspace skips hardlinks, junctions and symlinks', async t => {
  const dir = await sandbox(t);
  const outside = join(dir, 'outside');
  const ws = join(dir, 'ws');
  await mkdir(outside);
  await mkdir(ws);
  await writeFile(join(outside, 'secret.txt'), 'secret');
  await writeFile(join(ws, 'visible.txt'), 'ok');
  await link(join(outside, 'secret.txt'), join(ws, 'hardlink.txt'));
  await symlink(outside, join(ws, 'dirlink.md'), process.platform === 'win32' ? 'junction' : 'dir');

  try {
    await symlink(join(outside, 'secret.txt'), join(ws, 'leak.txt'), 'file');
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }

  const preview = createPreview();
  const root = await preview.grantWorkspace(ws);
  const entries = await preview.list(root.handle);
  assert.deepEqual(entries.map(entry => entry.name), ['visible.txt']);
  assert.deepEqual(await preview.read(entries[0].handle), { text: 'ok' });
});
