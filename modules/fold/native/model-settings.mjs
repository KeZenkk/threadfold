import {parseServices} from './service-channel.mjs';
import {serviceAbilities} from './service-abilities.mjs';
import {fixtureEvidence} from './fixture-evidence.mjs';
import {createReview,reviewTimeout} from './fixture-approval.mjs';
import {modelAccess,deny,digest} from './model-access.mjs';
import {requestPolicy} from '../runtime/request-adapter.mjs';
import {parseAbilityGrant,bindFixtureAbilities} from './fixture-abilities.mjs';
import {isModelId} from '../runtime/model-profile.mjs';

// This manifest is supplied by the isolated launcher, never by a submit payload.
// Only exact synthetic credentials and the two numeric loopback origins are eligible.
export function fixtureModels(root,raw,abilityRaw,reviewRaw,evidenceRaw,revision,servicesRaw) {
  let rows;
  try { rows=JSON.parse(raw); } catch { deny(); }
  if (!Array.isArray(rows) || rows.length!==2) deny();
  const grants=rows.map(({port,key,models,protocol})=>{
    if (!Number.isInteger(port) || port<1024 || port>65535 || typeof key!=='string' ||
        !/^pjomr-s9-[a-f0-9]{32}$/.test(key) || !Array.isArray(models) || !models.length ||
        models.length>32 || !models.every(isModelId)) deny();
    return {origin:`http://127.0.0.1:${port}`,key,models,...(protocol===undefined?{}:{protocol:requestPolicy(protocol)})};
  });
  if (grants[0].origin===grants[1].origin || grants[0].key===grants[1].key ||
      grants.some(g=>g.models.some(id=>grants.some(other=>id.includes(other.key))))) deny();
  const manifest=digest(grants);
  for(const g of grants) g.protocol ??= requestPolicy();
  const fixture=parseAbilityGrant(abilityRaw,grants[0]);
  const ms=reviewTimeout(reviewRaw);
  if (ms && !fixture) deny();
  if (evidenceRaw!==undefined && (!fixture || evidenceRaw!=='1')) deny();
  if(servicesRaw!==undefined && (!fixture || evidenceRaw!==undefined)) deny();
  const services=servicesRaw===undefined?undefined:parseServices(servicesRaw,grants,ms);
  return modelAccess(root,(topic,owner,serviceId,epoch,changed)=>{
    const scoped=fixture && fixture.ownerId===topic.ownerId && fixture.topicId===topic.topicId && fixture.epoch===epoch;
    const review=scoped && ms ? createReview({ownerId:topic.ownerId,topicId:topic.topicId,epoch,model:fixture.model,serviceId},ms,changed) : undefined;
    const policy=digest(['native-settings-v1',manifest,serviceId,topic.ownerId,topic.topicId,owner.agentId,owner.topicId,
      ...(scoped ? ['s11a-v1',fixture] : []),...(review ? ['s11b-v1',ms] : []),...(scoped && evidenceRaw ? ['s12b-v1'] : []),...(scoped && services?['s12d-v1',services]:[])]);
    return {policy,review,
      select({key,system}) {
        if (grants.some(g=>system.includes(g.key)) || services?.keys.some(k=>system.includes(k))) deny();
        return grants.find(g=>g.key===key);
      },
      capabilities(config,system) {
        if (!scoped || config.baseUrl!==grants[0].origin+'/v1' || config.modelId!==fixture.model || system!==fixture.role) return;
        if(services) {
          const scope=serviceAbilities(services,review);
          return {evidence:scope,bind:(profile,prompt)=>({prompt:{...prompt,services:scope}})};
        }
        return {evidence:evidenceRaw ? fixtureEvidence(revision) : undefined,
          bind:(profile,prompt)=>bindFixtureAbilities(profile,prompt,review)};
      },
    };
  });
}
