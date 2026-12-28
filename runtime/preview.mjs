import { randomUUID } from 'node:crypto';
import { lstat, realpath, open, opendir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

function check(ok) {
  if (!ok) throw new Error('Preview unavailable');
}

async function inspect(path, directory = false) {
  const stat = await lstat(path, { bigint: true });
  check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n);
  return stat;
}

function same(a, b) {
  check(a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs);
}

// One instance per trusted document. Only the main process calls grant*.
export function createPreview() {
  const grants = new Map();
  let root, generation = 0, selection = 0;
  function lookup(handle) {
    const item = grants.get(handle);
    check(item);
    return item;
  }
  function issue(item) {
    const handle = randomUUID();
    grants.set(handle, item);
    return { handle, name: basename(item.path) };
  }
  function revoke(handle) {
    lookup(handle);
    if (handle === root) {
      for (const [id, item] of grants) if (item.parent === root) grants.delete(id);
      root = undefined;
    }
    grants.delete(handle);
  }
  async function grantWorkspace(path) {
    const token = ++selection;
    const stat = await inspect(path, true);
    const canonical = await realpath(path);
    same(stat, await inspect(canonical, true));
    check(token === selection);
    if (root) revoke(root);
    const result = issue({ path: canonical, stat, kind: 'directory' });
    root = result.handle;
    return result;
  }
  async function grantImage(path) {
    const epoch = generation;
    check(/\.(png|jpe?g|webp|gif)$/i.test(path));
    const stat = await inspect(path);
    check(epoch === generation && stat.size <= 4194304n && grants.size < 320);
    return issue({ path, stat, kind: 'image' });
  }
  async function list(handle) {
    const dir = lookup(handle);
    check(handle === root);
    same(dir.stat, await inspect(dir.path, true));
    const entries = [];
    let scanned = 0;
    for await (const entry of await opendir(dir.path)) {
      if (++scanned > 1024 || entries.length >= 128) break;
      if (!entry.isFile() || !/\.(txt|md)$/i.test(entry.name)) continue;
      const path = join(dir.path, entry.name);
      const stat = await lstat(path, { bigint: true });
      if (stat.isFile() && stat.nlink === 1n) entries.push({ path, stat, kind: 'text', parent: handle });
    }
    same(dir.stat, await inspect(dir.path, true));
    check(handle === root);
    for (const [id, item] of grants) if (item.parent === handle) grants.delete(id);
    return entries.map(issue);
  }
  async function read(handle) {
    const item = lookup(handle);
    check(item.kind !== 'directory');
    const image = item.kind === 'image';
    const limit = image ? 4194304 : 262144;
    if (!image) {
      const dir = lookup(item.parent);
      same(dir.stat, await inspect(dir.path, true));
      check(dirname(await realpath(item.path)) === dir.path);
    }
    same(item.stat, await inspect(item.path));
    const file = await open(item.path, 'r');
    let bytes;
    try {
      const stat = await file.stat({ bigint: true });
      same(item.stat, stat);
      check(stat.isFile() && stat.nlink === 1n && stat.size <= limit);
      const buffer = Buffer.alloc(Number(stat.size) + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      check(offset === Number(stat.size));
      bytes = buffer.subarray(0, offset);
    } finally {
      await file.close();
    }
    lookup(handle);
    if (!image) return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
    const lower = item.path.toLowerCase();
    let mime;
    if (lower.endsWith('.png')) {
      check(bytes.length >= 45 && bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452');
      mime = 'image/png';
    } else if (lower.endsWith('.gif')) {
      check(bytes.length >= 14 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')));
      mime = 'image/gif';
    } else if (lower.endsWith('.webp')) {
      check(bytes.length >= 16 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP');
      mime = 'image/webp';
    } else {
      check(bytes.length >= 16 && bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.readUInt16BE(bytes.length - 2) === 0xffd9);
      mime = 'image/jpeg';
    }
    return { dataUrl: `data:${mime};base64,${bytes.toString('base64')}` };
  }
  function clear() {
    generation++;
    selection++;
    root = undefined;
    grants.clear();
  }
  return { grantWorkspace, grantImage, list, read, revoke, clear };
}
