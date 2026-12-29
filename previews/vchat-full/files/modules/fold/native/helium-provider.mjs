import {isId} from '../runtime/history.mjs';
import {validateApiKey} from '../runtime/model-profile.mjs';
import {HELIUM_LIMITS,requestPolicy} from '../runtime/request-adapter.mjs';
import {experienceReaders} from '../runtime/experience-tools.mjs';
import {deny,digest} from './model-access.mjs';

export const HELIUM_ORIGIN='https://gateway.example.invalid';
export const HELIUM_MODEL='aistudio/gemini-helium';
const endpoint=HELIUM_ORIGIN+'/v1/chat/completions';
const pending=new WeakMap();
const invalid=()=>{throw Error('INVALID_HELIUM_GRANT');};
const bounded=(n,max)=>Number.isSafeInteger(n)&&n>0&&n<=max;
function protectedStorage(storage) {
  return storage.isEncryptionAvailable()===true &&
    (process.platform!=='linux'||['gnome_libsecret','kwallet','kwallet5','kwallet6'].includes(storage.getSelectedStorageBackend?.()));
}

// The dialog and the issuer must agree even when launch spans an async boundary.
export function heliumPolicy(policy) {
  if(!policy || Object.getPrototypeOf(policy)!==Object.prototype) invalid();
  policy=Object.freeze({...policy});
  if(Object.keys(policy).sort().join(' ')!=='epoch maxInput maxOutput maxRequests profileId serviceId' ||
      !isId(policy.profileId)||!isId(policy.serviceId)||!bounded(policy.epoch,Number.MAX_SAFE_INTEGER)||
      !bounded(policy.maxRequests,HELIUM_LIMITS.maxRequests)||!bounded(policy.maxOutput,HELIUM_LIMITS.maxOutput)||
      !bounded(policy.maxInput,HELIUM_LIMITS.maxInput)||policy.maxInput<256) invalid();
  return policy;
}

// Trusted main-process issuer only. No IPC/CLI/environment/secret-store lookup.
// The caller transfers ownership of a disposable Buffer, never a persisted key.
// Keep the encrypted bytes only in this closure. Decrypt once per actual POST.
export function sealHeliumGrant(policy,token,storage,offline=false) {
  return seal(policy,token,storage,offline,false);
}
export function sealDailyGrant(record,token,storage) {
  return seal(record.policy,token,storage,false,true,record.previous);
}
function seal(policy,token,storage,offline,daily,previous) {
  if (!Buffer.isBuffer(token)) invalid();
  let ciphertext, fingerprint;
  try {
    policy=heliumPolicy(policy);
    if(token.length<16 || token.length>4096 || !protectedStorage(storage)) invalid();
    const value=validateApiKey(token.toString('utf8'));
    fingerprint=digest(value);
    ciphertext=storage.encryptString(value);
    if (!Buffer.isBuffer(ciphertext)||!ciphertext.length||ciphertext.includes(token)) invalid();
  } catch { if (Buffer.isBuffer(ciphertext)) ciphertext.fill(0); invalid(); }
  finally {token.fill(0);}
  const {profileId,serviceId,maxRequests,maxInput,maxOutput}=policy;
  let epoch=policy.epoch;
  const stamp=digest(['helium-v1',profileId,serviceId,endpoint,HELIUM_MODEL,fingerprint,maxRequests,maxInput,maxOutput]);
  // Only the daily launcher derives a new generation. The catalog lease still
  // rejects stale generations or a competing stamp for the same generation.
  if(daily && previous && previous.stamp!==stamp) {
    epoch++;
    if(!Number.isSafeInteger(epoch)){ciphertext.fill(0);invalid();}
  }
  const pin=Object.freeze({profileId,serviceId,epoch,stamp,experience:true,helium:true,...(daily?{daily:true}:{})});
  const continuity=Object.freeze({serviceId,epoch,enabled:true});
  const models=Object.freeze([HELIUM_MODEL]);
  const protocol=requestPolicy({json:true,interrupt:false,maxBytes:1048576});
  const life=new AbortController();
  let left=maxRequests;
  function erase(){ciphertext?.fill(0);ciphertext=undefined;}
  const ticket=Object.freeze({revoke(){
    pending.delete(ticket);left=0;
    erase();
    life.abort();
  }});
  function permit(url) {
    if(offline || url!==endpoint || !left || life.signal.aborted) deny();
  }
  function claimRequest(url) {
    permit(url);
    left--;
    try {
      if (!protectedStorage(storage)) deny();
      const value=validateApiKey(storage.decryptString(ciphertext));
      if(life.signal.aborted || digest(value)!==fingerprint) deny();
      // Drop the sealed copy on the last attempt without aborting that response.
      if(!left)erase();
      return 'Bearer '+value;
    } catch { ticket.revoke();deny(); }
  }
  pending.set(ticket,Object.freeze({pin,continuity,experienceModels:models,dispose:ticket.revoke,
    issue(topic,owner,id,generation) {
      if(life.signal.aborted || id!==serviceId || generation!==epoch || topic.ownerType!=='agent') deny();
      return {privateEndpoint:HELIUM_ORIGIN,helium:true,claimRequest,maxInput,maxOutput,
        policy:digest([stamp,topic.ownerId,topic.topicId,owner.agentId,owner.topicId]),
        select({address,key,model}) {
          permit(endpoint);
          if(model!==HELIUM_MODEL||![undefined,null,''].includes(address)||![undefined,null,''].includes(key)) deny();
          // Only a non-secret sentinel ever reaches profile.authorize / Pi / tool checks.
          return {origin:HELIUM_ORIGIN,key:'sealed-transport-only',protocol,models};
        },
        capabilities:()=>({bind:(_profile,prompt)=>({prompt:{...prompt,signal:life.signal},packs:[{
          id:'experience',version:'1',manual:'Read-only local tools.',loaded:true,readers:experienceReaders(),
        }]})}),
      };
    },
  }));
  return ticket;
}

export function consumeHeliumGrant(ticket) {
  const provider=pending.get(ticket);
  if(!provider) invalid();
  pending.delete(ticket);
  return provider;
}
