import {randomUUID} from 'node:crypto';
import {join,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {lstat,mkdir,readFile,readdir,writeFile,rm,rename} from 'node:fs/promises';
import {hash,validId} from './native/forge-contract.mjs';
import {lease} from './native/owner.mjs';
import {archiveStore} from './runtime/archive.mjs';
import {isId} from './runtime/history.mjs';

const scope=(a,t)=>hash(JSON.stringify(['agent',a,t]));
const file=(root,a,t)=>join(root,'fold-keys','archive-'+scope(a,t)+'.json');
const stat=path=>lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e;});
const profileFile=root=>join(root,'fold-keys','archive-profile.json');
async function grant(path,id){
  const s=await stat(path);if(!s)return;
  if(!s.isFile()||s.size>512)throw Error('INVALID_ARCHIVE_GRANT');
  const g=JSON.parse(await readFile(path,'utf8'));
  if(g.version!==1||g.scope!==id||!(g.id===null||isId(g.id)))throw Error('INVALID_ARCHIVE_GRANT');
  return g.id;
}
export async function archiveGrant(root,{ownerId:a,topicId:t}){
  const id=scope(a,t),local=await grant(file(root,a,t),id);
  if(local!==undefined)return local??undefined;
  const seed=await grant(profileFile(root),'profile');
  if(!seed)return;
  const h=hash(seed+':'+id);
  return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20,32)].join('-');
}
async function prune(dir){
  if(!await stat(dir))return;
  if(!(await lstat(dir)).isDirectory())throw Error('INVALID_SCOPE');
  for(const e of await readdir(dir,{withFileTypes:true}))if(e.isDirectory()&&/^topic-[0-9a-f-]{73}$/.test(e.name))await archiveStore(join(dir,e.name)).prune([]);
}
async function write(path,scope,id){
  const tmp=path+'.'+randomUUID()+'.tmp';
  try{await writeFile(tmp,JSON.stringify({version:1,scope,id}),{flag:'wx',flush:true,mode:0o600});await rename(tmp,path);}
  finally{await rm(tmp,{force:true});}
}
export async function configureArchive(root,a,t,mode){
  const shared=t===undefined&&mode===undefined;
  if(shared)mode=a;
  if(!isAbsolute(root)||(!shared&&(!validId(a)||!validId(t)))||!['on','off'].includes(mode))throw Error('Usage: node archive-grant.mjs <absolute profile> [<agent> <topic>] on|off');
  const routes=join(root,'fold-routes'),keys=join(root,'fold-keys');
  if(!(await lstat(root)).isDirectory()||!(await lstat(routes)).isDirectory())throw Error('INVALID_ROOT');
  const release=await lease(routes);
  try{
    const id=shared?'profile':scope(a,t),path=shared?profileFile(root):file(root,a,t);
    await mkdir(keys,{recursive:true,mode:0o700});
    if(!(await lstat(keys)).isDirectory())throw Error('INVALID_ROOT');
    if(shared){
      if(mode==='on'){
        if(!await grant(path,id))await write(path,id,randomUUID());
      }else{
        await rm(path,{force:true});
        for(const name of await readdir(keys))if(/^archive-[a-f0-9]{64}\.json$/.test(name))await rm(join(keys,name),{force:true});
        for(const name of await readdir(routes))if(/^scope-[a-f0-9]{64}$/.test(name))await prune(join(routes,name));
      }
    }else if(mode==='on'){
      const card=JSON.parse(await readFile(join(root,'Agents',a,'config.json'),'utf8'));
      if(card.topics.filter(x=>x.id===t).length!==1)throw Error('UNKNOWN_TOPIC');
      if(!await archiveGrant(root,{ownerId:a,topicId:t}))await write(path,id,randomUUID());
    }else{
      await write(path,id,null);
      await prune(join(routes,'scope-'+id));
    }
  }finally{await release();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  await configureArchive(...process.argv.slice(2));console.log('Archive:',process.argv.at(-1));
}
