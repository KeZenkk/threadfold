import * as fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {verifyStage} from './tree-digest.mjs';

const key = name => createHash('sha256').update(name).digest('hex');
// Grants must independently pin recordHash before any code is loaded.
export async function inspectPi(root,id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw Error('INVALID_ID');
  const dir = path.join(await fs.realpath(root),'pi-packages',id);
  const file = path.join(dir,'record.json');
  if (path.relative(file,await fs.realpath(file))) throw Error('INVALID_STORE');
  const raw = await fs.readFile(file,'utf8');
  const record = JSON.parse(raw);
  if (record.id!==id || key(record.name)!==id) throw Error('INVALID_RECORD');
  const cwd = path.join(dir,'payload');
  await verifyStage({cwd,treeHash:record.treeHash});
  return {record,recordHash:key(raw),cwd};
}
export function assertValidAgentId(agentId) {
  if (
    typeof agentId !== 'string' ||
    agentId.length === 0 ||
    agentId.trim() !== agentId ||
    /[\r\n\0]/.test(agentId)
  ) {
    throw new Error(`Invalid agentId "${agentId}": must be a non-empty trimmed string without control characters`);
  }
}

export async function location(root,id,agentId,create=false) {
  assertValidAgentId(agentId);
  if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id)) throw Error('INVALID_ID');
  const dir=path.join(await fs.realpath(root),'pi-grants');
  if(create) await fs.mkdir(dir,{recursive:true});
  if(path.relative(dir,await fs.realpath(dir))) throw Error('INVALID_GRANT_DIR');
  const owner=createHash('sha256').update(agentId).digest('hex');
  return path.join(dir,`${owner}-${id}.json`);
}
export async function authorizedPi(root,id,agentId,expectedHash) {
  const pkg=await inspectPi(root,id);
  let grant;
  try {
    const file=await location(root,id,agentId);
    const stat=await fs.lstat(file);
    if(!stat.isFile()||stat.nlink!==1||stat.size>4096) throw Error('INVALID_GRANT');
    grant=JSON.parse(await fs.readFile(file,'utf8'));
  } catch(e){if(e.code==='ENOENT') throw Error('PLUGIN_REVOKED'); throw e;}
  if(grant.id!==id||grant.agentId!==agentId||grant.recordHash!==pkg.recordHash||expectedHash!==pkg.recordHash) throw Error('PLUGIN_REVOKED');
  return pkg;
}

// Candidate pins only. packageReaders must recheck authorization before import.
export async function piCandidates(root,agentId) {
  assertValidAgentId(agentId);
  const prefix=createHash('sha256').update(agentId).digest('hex')+'-';
  const result=[];
  let dir,files;
  try {
    dir=path.dirname(await location(root,'0'.repeat(64),agentId));
    files=await fs.readdir(dir);
  } catch(e){if(e.code==='ENOENT') return []; throw e;}
  for(const file of files.sort()) {
    if(!file.startsWith(prefix)||!/^[a-f0-9]{64}\.json$/.test(file.slice(prefix.length))) continue;
    const id=file.slice(prefix.length,-5);
    try {
      const target=path.join(dir,file), stat=await fs.lstat(target);
      if(!stat.isFile()||stat.nlink!==1||stat.size>4096) continue;
      const grant=JSON.parse(await fs.readFile(target,'utf8'));
      if(grant.agentId===agentId&&grant.id===id&&typeof grant.recordHash==='string'&&/^[a-f0-9]{64}$/.test(grant.recordHash)) result.push({id,recordHash:grant.recordHash});
    } catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError)) throw e;}
  }
  return result;
}
