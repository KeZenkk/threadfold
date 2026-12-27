import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fs from 'node:fs/promises';
import { agentFiles } from '../runtime/prompt/agent.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'tf-agent-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  let name = 'Nova';
  const files = await agentFiles(root, id, () => name);
  const path = join(await files.check(), 'system.md');
  return { root, id, files, path, rename(value) { name = value; }, read: () => files.snapshot(new AbortController().signal) };
}

test('stable agent directory, literal renamed identity and one fresh snapshot per run', async t => {
  const { root, id, path, rename, read, files } = await fixture(t);
  assert.match((await read()).system, /Nova/);
  rename('{{Date}}');
  assert.match((await read()).system, /\{\{Date\}\}/);
  await fs.writeFile(path, '独立角色');
  const other = await agentFiles(root, randomUUID(), () => 'Nova');
  assert.notEqual(await other.check(), await files.check());
  assert.equal((await read()).system, '独立角色');
  await assert.rejects(files.snapshot(AbortSignal.abort()));
  await fs.unlink(path);
  const reopened = await agentFiles(root, id, () => 'Nova');
  await assert.rejects(reopened.snapshot(new AbortController().signal));
});

test('agent file fails closed on traversal, invalid UTF-8, huge files, links and directory replacement', async t => {
  const { root, id, path, read, files } = await fixture(t);
  await assert.rejects(agentFiles(root, '../escape', () => 'bad'));
  for (const body of ['', Buffer.from([255]), 'x'.repeat(131073), '{{missing}}']) {
    await fs.writeFile(path, body);
    await assert.rejects(read());
  }
  await fs.writeFile(path, 'private');
  await fs.link(path, join(root, 'linked'));
  await assert.rejects(read());
  const dir = await files.check();
  const target = join(root, 'moved');
  await fs.rename(dir, target);
  await fs.symlink(target, dir, 'junction');
  await assert.rejects(read());
  await assert.rejects(agentFiles(root, id, () => 'bad'));
});
