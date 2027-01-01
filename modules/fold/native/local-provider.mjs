import {createHash} from 'node:crypto';
import {isId} from '../runtime/history.mjs';
import {isModelId} from '../runtime/model-profile.mjs';
import {requestPolicy} from '../runtime/request-adapter.mjs';
import {deny,digest} from './model-access.mjs';

// The launcher supplies a pin, not the user's secret. This distribution has
// one built-in provider. No credentials, URLs or code from a renderer grant.
export function localProvider(raw) {
  const invalid=()=>{ throw Error('INVALID_LOCAL_GRANT'); };
  if (typeof raw!=='string' || raw.length>8192) invalid();
  let grant;
  try { grant=JSON.parse(raw); } catch { invalid(); }
  if (!grant || Object.keys(grant).sort().join(' ')!=='epoch keySha256 models port profileId protocol serviceId') invalid();
  const {serviceId,profileId,epoch,keySha256,port,models}=grant;
  if (!isId(profileId) || !isId(serviceId) || !Number.isSafeInteger(epoch) || epoch<1 ||
      !Number.isInteger(port) || port<1024 || port>65535 ||
      typeof keySha256!=='string' || !/^[a-f0-9]{64}$/.test(keySha256) ||
      !Array.isArray(models) || !models.length || models.length>32 ||
      !models.every(isModelId) || models.includes('*') || new Set(models).size!==models.length) invalid();
  const protocol=requestPolicy(grant.protocol);
  const origin=`http://127.0.0.1:${port}`;
  const stamp=digest(['local-v1',profileId,serviceId,origin,keySha256,models,protocol]);
  const continuity=Object.freeze({serviceId,epoch,enabled:true});
  const pin=Object.freeze({profileId,serviceId,epoch,stamp});
  Object.freeze(models);
  return Object.freeze({pin,continuity,
    issue(topic,owner,id,generation) {
      if (id!==serviceId || generation!==epoch || topic.ownerType!=='agent') deny();
      return {
        policy:digest([stamp,topic.ownerId,topic.topicId,owner.agentId,owner.topicId]),
        select({key,model,system}) {
          if (typeof key!=='string' || !/^local-only-[a-f0-9]{32}$/.test(key) ||
              createHash('sha256').update(key).digest('hex')!==keySha256 ||
              models.some(name=>name.includes(key)) || system.includes(key) || !models.includes(model)) deny();
          return {origin,key,models,protocol};
        }
      };
    }
  });
}
