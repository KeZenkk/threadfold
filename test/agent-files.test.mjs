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

test('cancel between chunks or replace the open role: never accept a stale snapshot', async t => {
  const { path, files } = await fixture(t);
  const handle = await fs.open(path, 'r');
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  const read = proto.read;
  const ctrl = new AbortController();
  let count = 0;
  const body = 'x'.repeat(200000);
  await fs.writeFile(path, body);
  t.mock.method(proto, 'read', async function (...args) {
    const result = await read.apply(this, args);
    if (++count === 1) ctrl.abort();
    else if (count === 2) {
      await fs.rename(path, path + '.old');
      await fs.writeFile(path, body);
    }
    return result;
  });
  await assert.rejects(files.snapshot(ctrl.signal), { name: 'AbortError' });
  assert.equal(count, 1);
  await assert.rejects(files.snapshot(new AbortController().signal), /INVALID_AGENT/);
});

test('agent file fails closed on traversal, invalid UTF-8, links and directory replacement', async t => {
  const { root, id, path, read, files } = await fixture(t);
  await assert.rejects(agentFiles(root, '../escape', () => 'bad'));
  for (const body of ['', Buffer.from([255]), Buffer.concat([Buffer.alloc(131072, 65), Buffer.from([0xe4])]), 'x<---VCP记忆思维区Start--->']) {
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

test('role Markdown preserves foreign placeholders without resolving files or losing tray boundaries', async t => {
  const { path, read, rename } = await fixture(t);
  const tray = text => `<---VCP记忆思维区Start--->${text}<---VCP记忆思维区End--->`;
  const foreign = '{{missing}} {{插件::参数}} {{path/x}} {{__proto__}} {{未闭合';
  rename('{{Date}}');
  await fs.writeFile(path, tray('{{memo}}') + '角色 {{AgentName}} ' + foreign + tray('next {{source}}') + ' {{Time}}');
  const result = await read();
  assert.equal(result.tail, '{{memo}}\nnext {{source}}');
  assert.ok(result.system.startsWith('角色 {{Date}} ' + foreign + ' '));
  assert.doesNotMatch(result.system, /\{\{Time\}\}|memo|source/);
  await fs.writeFile(path, '{{missing}}');
  assert.equal((await read()).system, '{{missing}}');
});
