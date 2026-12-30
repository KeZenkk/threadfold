import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,link} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {treeDigest,verifyStage} from './tree-digest.mjs';

test('dependency edits invalidate staging even with unchanged lock',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'tf-tree-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const dep=join(cwd,'node_modules','dep');
  await mkdir(dep,{recursive:true});
  await writeFile(join(cwd,'package-lock.json'),'{}');
  const file=join(dep,'index.js');
  await writeFile(file,'original');
  const stage={cwd,treeHash:await treeDigest(cwd)};
  await verifyStage(stage);
  await writeFile(file,'modified');
  await assert.rejects(verifyStage(stage),/PACKAGE_TREE_CHANGED/);
  await link(file,join(dep,'copy.js'));
  await assert.rejects(verifyStage(stage),/INVALID_PACKAGE_FILE/);
});
