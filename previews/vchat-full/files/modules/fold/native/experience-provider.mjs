import {isId} from '../runtime/history.mjs';
import {isModelId} from '../runtime/model-profile.mjs';
import {requestPolicy} from '../runtime/request-adapter.mjs';
import {experienceReaders} from '../runtime/experience-tools.mjs';
import {deny,digest} from './model-access.mjs';

// The launcher supplies a fresh, synthetic-only grant. No endpoint, secret,
// code or optional permission can be selected by the renderer.
export function experienceProvider(raw) {
  const invalid=()=>{throw Error('INVALID_EXPERIENCE_GRANT');};
  if (typeof raw!=='string'||raw.length>4096) invalid();
  let grant;
  try { grant=JSON.parse(raw); } catch { invalid(); }
  if (!grant || Object.keys(grant).sort().join(' ')!==
      'epoch key maxOutput maxRequests models port profileId serviceId') invalid();
  const {profileId,serviceId,epoch,port,models,maxRequests,maxOutput}=grant;
  let key=grant.key;
  if (!isId(profileId)||!isId(serviceId)||!Number.isSafeInteger(epoch)||epoch<1||
      !Number.isInteger(port)||port<1024||port>65535||
      typeof key!=='string'||!/^e1-only-[a-f0-9]{32}$/.test(key)||
      !Number.isInteger(maxRequests)||maxRequests<1||maxRequests>64||
      !Number.isInteger(maxOutput)||maxOutput<1||maxOutput>4096||
      !Array.isArray(models)||!models.length||models.length>8||new Set(models).size!==models.length||
      !models.every(id=>isModelId(id)&&/^[a-zA-Z0-9._-]{1,96}$/.test(id)&&!id.includes(key))) invalid();
  raw=undefined;grant=null;
  const origin=`http://127.0.0.1:${port}`;
  const stamp=digest(['experience-v1',profileId,serviceId,origin,digest(key),models,maxRequests,maxOutput]);
  const continuity=Object.freeze({serviceId,epoch,enabled:true});
  const pin=Object.freeze({profileId,serviceId,epoch,stamp,experience:true});
  const protocol=requestPolicy({json:true,interrupt:false,maxBytes:1048576});
  const address=origin+'/v1/chat/completions';
  let left=maxRequests;
  // Synchronous reservation at dispatch, shared by every topic and retry.
  function claimRequest(url) {
    if (!key || url!==address || left<=0) deny();
    left--;
  }
  return Object.freeze({pin,continuity,experienceModels:Object.freeze(models),dispose(){key=null;left=0;},
    issue(topic,owner,id,generation) {
      if (!key || id!==serviceId || generation!==epoch || topic.ownerType!=='agent') deny();
      return {
        policy:digest([stamp,topic.ownerId,topic.topicId,owner.agentId,owner.topicId]),
        privateEndpoint:origin,claimRequest,maxOutput,
        select({address:globalUrl,key:globalKey,model,system}) {
          if (!key || left<=0 || ![undefined,null,''].includes(globalUrl) || ![undefined,null,''].includes(globalKey) ||
              !models.includes(model)||system.includes(key)) deny();
          return {origin,key,protocol,models};
        },
        capabilities:()=>({bind:(_profile,prompt)=>({prompt,packs:[{
          id:'experience',version:'1',manual:'Local read-only tools only.',loaded:true,readers:experienceReaders(),
        }]})}),
      };
    }
  });
}
