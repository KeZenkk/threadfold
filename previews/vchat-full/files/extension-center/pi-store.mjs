import {verifyStage} from './tree-digest.mjs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {stagePi} from './stage-pi.mjs';
export {inspectPi} from '../modules/fold/native/pi-access.mjs';

const key = name => createHash('sha256').update(name).digest('hex');
// Worker only. Publication does not grant permission to execute.
export async function installPi(root,{name,version,sdk}) {
  const store = path.join(await fs.realpath(root),'pi-packages');
  await fs.mkdir(store,{recursive:true});
  if (path.relative(store,await fs.realpath(store))) throw Error('INVALID_STORE');
  const tmp = await fs.mkdtemp(path.join(store,'.install-'));
  try {
    const {cwd,...metadata} = await stagePi({name,version,sdk,staging:tmp});
    const id = key(name);
    const record = {id,name,version,...metadata};
    const payload = path.join(tmp,'payload');
    await fs.rename(cwd,payload);
    await fs.writeFile(path.join(tmp,'record.json'),JSON.stringify(record),{flag:'wx'});
    await verifyStage({cwd:payload,treeHash:record.treeHash});
    const dest = path.join(store,id);
    if (await fs.lstat(dest).catch(e=>{if(e.code!=='ENOENT') throw e;})) throw Error('ALREADY_INSTALLED');
    await fs.rename(tmp,dest);
    return record;
  } catch (error) {
    await fs.rm(tmp,{recursive:true,force:true});
    throw error;
  }
}
