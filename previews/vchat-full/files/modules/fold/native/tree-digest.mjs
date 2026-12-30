import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,readdir} from 'node:fs/promises';
import {join} from 'node:path';

// Hash the complete staged tree, not just the top-level npm tarball.
export async function treeDigest(root) {
  const hash = createHash('sha256');
  async function visit(dir, rel) {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('INVALID_PACKAGE_DIRECTORY');
    hash.update(JSON.stringify(['directory',rel]));
    for (const name of (await readdir(dir)).sort()) {
      const file = join(dir,name), key = `${rel}/${name}`;
      const info = await lstat(file);
      if (info.isDirectory()) { await visit(file,key); continue; }
      if (!info.isFile() || info.nlink !== 1) throw Error('INVALID_PACKAGE_FILE');
      const content = createHash('sha256');
      for await (const chunk of createReadStream(file)) content.update(chunk);
      hash.update(JSON.stringify(['file',key,content.digest('hex')]));
    }
  }
  await visit(root,'');
  return hash.digest('hex');
}

export async function verifyStage(stage) {
  if (await treeDigest(stage.cwd) !== stage.treeHash) throw Error('PACKAGE_TREE_CHANGED');
}
