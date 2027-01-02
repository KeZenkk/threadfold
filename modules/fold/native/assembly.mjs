import { join } from 'node:path';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { openRouter } from './router.mjs';
import { openNativeHost } from './host.mjs';

async function topics(root,folder,ownerType) {
  const list=[],base=join(root,folder);
  if (!(await lstat(base)).isDirectory()) throw Error('INVALID_OWNER_ROOT');
  for (const d of await readdir(base,{withFileTypes:true})) {
    if (d.isSymbolicLink()) throw Error('INVALID_OWNER_ROOT');
    if (!d.isDirectory()) continue;
    const file=join(base,d.name,'config.json');
    if (!(await lstat(file)).isFile()) throw Error('INVALID_OWNER_CONFIG');
    const data=JSON.parse(await readFile(file,'utf8'));
    for (const t of [...data.topics??[],...data.archivedTopics??[]]) list.push({ownerType,ownerId:d.name,topicId:t.id});
  }
  return list;
}

// Both entry points check native ownership before opening a session. No launch
// flags, service list or model credentials are interpreted in this layer.
export async function assembleHost({app,root,getWindow,composerDraftStore,continuity,settings,
  multi=true,product=false,handoff,sampleTools=false,port,flowForTopic}) {
  if (product && (!multi || !settings || !continuity || handoff || sampleTools || port!==undefined)) throw Error('INVALID_PRODUCT_MODE');
  const roots=await readdir(root);
  if (roots.includes(multi?'fold-s12':'fold-routes')) throw Error('FOLD_MODE_MISMATCH');
  const groups=multi && roots.includes('AgentGroups') ? await topics(root,'AgentGroups','group') : [];
  const initial=()=>topics(root,'Agents','agent');
  async function verifyCreation({ownerId,topicId},at) {
    const file=join(root,'Agents',ownerId,'config.json');
    const legacy=join(root,'UserData',ownerId,'topics',topicId,'history.json');
    try {await lstat(legacy);throw Error('LEGACY_HISTORY_CONFLICT');}
    catch (error) {if (error.code!=='ENOENT') throw error;}
    try {
      if (!(await lstat(file)).isFile()) throw Error('INVALID_CONFIG');
      const config=JSON.parse(await readFile(file,'utf8'));
      const matches=config.topics.filter(t=>t.id===topicId);
      if (!matches.length) return false;
      if (matches.length!==1 || matches[0].createdAt!==at) throw Error('CREATION_CONFLICT');
      return true;
    } catch (error) {if(error.code==='ENOENT') return false;throw error;}
  }
  const open=multi ? openRouter : openNativeHost;
  return open({root:join(root,multi?'fold-routes':'fold-s12'),initial,getWindow,composerDraftStore,
    continuity,settings,verifyCreation,groups,handoff,sampleTools,product,port,flowForTopic,
    url:pathToFileURL(join(app.getAppPath(),'main.html')).href});
}
