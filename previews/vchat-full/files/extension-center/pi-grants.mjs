import * as fs from 'node:fs/promises';
import {writeJsonAtomic} from './cli.mjs';
import {location,inspectPi} from '../modules/fold/native/pi-access.mjs';
export {authorizedPi,piCandidates} from '../modules/fold/native/pi-access.mjs';
export async function grantPi(root,id,agentId,confirmedHash) {
  const file=await location(root,id,agentId,true);
  const {recordHash}=await inspectPi(root,id);
  if(recordHash!==confirmedHash) throw Error('STALE_CONFIRMATION');
  await writeJsonAtomic(file,{id,agentId,recordHash});
}
export async function revokePi(root,id,agentId) {
  try {await fs.unlink(await location(root,id,agentId));}
  catch(e){if(e.code!=='ENOENT') throw e;}
}
