import {join} from 'node:path';
import {writeFile,readFile} from 'node:fs/promises';
import {assembleHost} from './assembly.mjs';
import {modelAccess,deny} from './model-access.mjs';

// Internal composition root. Only deployment selects a provider; no dynamic
// module paths, ambient flags, renderer callbacks or grant objects in IPC.
export async function openProduct({root,app,getWindow,composerDraftStore,flowForTopic},provider,isEnabled) {
  const {pin,continuity}=provider;
  const settings=modelAccess(root,(...args)=>{
    const scope=provider.issue(...args);
    return {...scope,async select(value){
      if (!await isEnabled()) deny();
      return scope.select(value);
    }};
  });
  const host=await assembleHost({root,app,getWindow,composerDraftStore,flowForTopic,settings,continuity,product:pin});
  try {
    const marker=join(root,'fold-profile');
    try {await writeFile(marker,pin.profileId,{flag:'wx',mode:0o600,flush:true});}
    catch (error) {
      if (error.code!=='EEXIST') throw error;
      if (await readFile(marker,'utf8')!==pin.profileId) throw Error('FOLD_PROFILE_MISMATCH');
    }
    if (provider.keyStore) {
      host.keyStore=provider.keyStore;
      host.desktopMode=true;
    }
    if (provider.experienceModels) {
      host.experienceModels=provider.experienceModels;
      host.deliver=async()=>({success:false,error:'FOLD_ROUTE_DENIED'});
      host.registerFile=async()=>false;
      const drain=host.drain;
      host.drain=async()=>{
        const done=await drain();
        if(done) provider.dispose();
        return done;
      };
    }
    return host;
  } catch (error) {
    await host.drain();
    throw error;
  }
}
