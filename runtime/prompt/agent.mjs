import { constants, promises as fs } from 'node:fs';
import { join, relative } from 'node:path';
import { isId } from '../history.mjs';
import { createPrompt } from './template.mjs';

const invalid = () => { throw new Error('INVALID_AGENT'); };
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const limit = 128 * 1024;

async function directory(path) {
  const stat = await fs.lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || relative(path, await fs.realpath(path))) invalid();
  return stat;
}

async function ensure(path) {
  try { await fs.mkdir(path, { mode: 0o700 }); return true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; return false; }
}

export async function agentFiles(root, id, nameOf) {
  if (!isId(id)) invalid();
  const parent = join(await fs.realpath(root), 'agents');
  await ensure(parent);
  await directory(parent);
  const folder = join(parent, id);
  const fresh = await ensure(folder);
  const identity = await directory(folder);
  if (fresh) {
    await fs.writeFile(join(folder, 'system.md'), '你是{{AgentName}}。用用户使用的语言回答，明确区分事实和推测。\n',
      { mode: 0o600, flag: 'wx' });
  }
  async function check() {
    if (!same(identity, await directory(folder))) invalid();
    return folder;
  }
  async function read(file) {
    const path = join(await check(), file);
    const before = await fs.lstat(path);
    if (!before.isFile() || before.nlink !== 1 || before.size > limit) invalid();
    const handle = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!same(before, stat) || stat.nlink !== 1 || stat.size > limit) invalid();
      const bytes = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      await check();
      if (offset !== stat.size || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || after.nlink !== 1) invalid();
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
    } finally { await handle.close(); }
  }
  async function snapshot(signal) {
    signal.throwIfAborted();
    const system = await read('system.md');
    signal.throwIfAborted();
    return createPrompt({ system, agentName: nameOf() }).snapshot(signal);
  }
  return Object.freeze({ check, snapshot });
}
