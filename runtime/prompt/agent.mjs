import { constants, promises as fs } from 'node:fs';
import { join, relative } from 'node:path';
import { isId } from '../history.mjs';
import { createPrompt } from './template.mjs';

const invalid = () => { throw new Error('INVALID_AGENT'); };
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a, b) => same(a, b) && b.isFile() && b.nlink === 1n &&
  a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

async function directory(path) {
  const stat = await fs.lstat(path, { bigint: true });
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
  async function read(signal) {
    const path = join(await check(), 'system.md');
    const before = await fs.lstat(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) invalid();
    signal.throwIfAborted();
    const handle = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const chunks = [];
    try {
      if (!unchanged(before, await handle.stat({ bigint: true }))) invalid();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const bytes = Buffer.allocUnsafe(64 * 1024);
      let remaining = before.size;
      while (remaining > 0n) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, 0, Math.min(bytes.length, Number(remaining)), null);
        if (!bytesRead) invalid();
        chunks.push(decoder.decode(bytes.subarray(0, bytesRead), { stream: true }));
        remaining -= BigInt(bytesRead);
      }
      chunks.push(decoder.decode());
      if (!unchanged(before, await handle.stat({ bigint: true }))) invalid();
    } finally { await handle.close(); }
    await check();
    if (!unchanged(before, await fs.lstat(path, { bigint: true }))) invalid();
    signal.throwIfAborted();
    return chunks.join('');
  }
  async function snapshot(signal) {
    signal.throwIfAborted();
    const system = await read(signal).catch(() => { signal.throwIfAborted(); invalid(); });
    signal.throwIfAborted();
    return createPrompt({ system, agentName: nameOf(), roleMarkdown: true }).snapshot(signal);
  }
  return Object.freeze({ check, snapshot });
}
