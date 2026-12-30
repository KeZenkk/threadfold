import * as fs from 'node:fs/promises';
import path from 'node:path';
import {inspectPi} from './pi-store.mjs';

export async function uninstallPi(root,id,confirmedHash){
  const base=await fs.realpath(root);
  const {recordHash}=await inspectPi(base,id);
  if(recordHash!==confirmedHash) throw Error('STALE_CONFIRMATION');
  const grants=path.join(base,'pi-grants');
  let names=[];
  try {
    if(path.relative(grants,await fs.realpath(grants))) throw Error('INVALID_GRANT_DIR');
    names=await fs.readdir(grants);
  } catch(e){if(e.code!=='ENOENT') throw e;}
  const quarantine=await fs.mkdtemp(path.join(base,'pi-quarantine-'));
  // Fail closed: never remove the package while old grants remain active.
  for(const name of names){
    if(!/^[a-f0-9]{64}-[a-f0-9]{64}\.json$/.test(name)||!name.endsWith(`-${id}.json`)) continue;
    await fs.rename(path.join(grants,name),path.join(quarantine,name));
  }
  await fs.rename(path.join(base,'pi-packages',id),path.join(quarantine,'package'));
  return quarantine;
}