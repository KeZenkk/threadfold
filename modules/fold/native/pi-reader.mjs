import {mkdtemp,rm,realpath,lstat} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {authorizedPi} from './pi-access.mjs';
// Trusted tools only. Importing an extension executes its code.
export async function packageReaders({root,id,agentId,recordHash,sdk,reserved=[]}) {
  const check=()=>authorizedPi(root,id,agentId,recordHash);
  const {cwd,record}=await check();
  if(typeof record.name!=='string'||!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(record.name)) throw Error('INVALID_RECORD');
  // stagePi stores paths relative to the installed package, not the payload.
  const packageRoot=path.join(cwd,'agent','npm','node_modules',record.name);
  const paths=[];
  for(const rel of record.entries){
    const entry=path.resolve(packageRoot,rel), local=path.relative(packageRoot,entry);
    if(!local || local.startsWith('..') || path.isAbsolute(local) || path.isAbsolute(rel) ||
       path.relative(entry,await realpath(entry)) || !(await lstat(entry)).isFile()) throw Error('INVALID_EXTENSION_PATH');
    paths.push(entry);
  }
  const tmp=await mkdtemp(path.join(tmpdir(),'fold-package-'));
  try {
    await check();
    const loaded=await sdk.discoverAndLoadExtensions(paths,tmp,tmp);
    if(loaded.errors.length || loaded.extensions.length!==paths.length) throw Error('PI_LOAD_FAILED');
    const readers=[], names=new Set(reserved);
    for(const ext of loaded.extensions){
      if(ext.handlers?.size || ext.commands?.size || ext.shortcuts?.size || ext.flags?.size) throw Error('UNSUPPORTED_PI_FEATURE');
      for(const item of ext.tools.values()){
        const def=item.definition??item, name=def.name;
        if(typeof name!=='string'||!/^[a-z][a-z0-9_]{0,55}$/.test(name)||typeof def.execute!=='function') throw Error('INVALID_PI_TOOL');
        if(names.has(name)) throw Error(`PI_TOOL_CONFLICT:${name}`);
        names.add(name);
        readers.push({name,pi:true,pluginDigest:recordHash,description:def.description,parameters:def.parameters,
          async read(args,signal,callId){
            signal?.throwIfAborted();
            await check();
            signal?.throwIfAborted();
            return def.execute(callId,args,signal);
          }});
      }
    }
    if(!readers.length) throw Error('NO_PI_TOOLS');
    await check();
    return readers;
  } finally {await rm(tmp,{recursive:true,force:true});}
}
