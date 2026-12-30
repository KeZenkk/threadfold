import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {createModelProfile,normalizeBaseUrl,isModelId} from '../runtime/model-profile.mjs';
import {attachments} from './attachments.mjs';

export const deny=()=>{throw Error('FOLD_MODEL_DENIED');};
export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function json(file) {
  if (!(await lstat(file)).isFile()) deny();
  return JSON.parse(await readFile(file,'utf8'));
}
function number(value,min,max,integer=false) {
  if (value==null || value==='') return undefined;
  if (typeof value==='string' && /^(?:\d+\.?\d*|\.\d+)$/.test(value)) value=Number(value);
  if (!Number.isFinite(value) || value<min || value>max || (integer&&!Number.isSafeInteger(value))) deny();
  return value;
}

// Only the main-process issuer can grant a destination. Saved settings select
// a grant, never create one. A policy change must also advance its epoch.
export function modelAccess(root,issue) {
  return (topic,owner,serviceId,epoch,changed)=>{
    if (topic.ownerType!=='agent' || !/^[a-zA-Z0-9_-]{1,180}$/.test(topic.ownerId)) deny();
    const scope=issue(topic,owner,serviceId,epoch,changed);
    const {policy,review}=scope;
    const dedicated=Object.hasOwn(scope,'privateEndpoint');
    if (!/^[a-f0-9]{64}$/.test(policy)) deny();
    const media=attachments(root),agents=join(root,'Agents'),dir=join(agents,topic.ownerId);
    async function read() {
      if (!(await lstat(agents)).isDirectory() || !(await lstat(dir)).isDirectory()) deny();
      const [s,a]=await Promise.all([json(join(root,'settings.json')),json(join(dir,'config.json'))]);
      if (![undefined,false,'false'].includes(s.enableVcpToolInjection) || !isModelId(a.model) ||
          ![undefined,true,'true',false,'false'].includes(a.streamOutput) ||
          !Array.isArray(a.topics) || a.topics.filter(t=>t?.id===topic.topicId).length!==1) deny();
      const stream=a.streamOutput!==false && a.streamOutput!=='false';
      const raw=a.systemPrompt ?? '',name=a.name || topic.ownerId;
      if (typeof raw!=='string' || typeof name!=='string' || raw.length>65536 || name.length>180) deny();
      const system=raw.trim().replaceAll('{{AgentName}}',()=>name);
      if (system.length>65536) deny();
      if ((scope.helium || scope.desktop) && (s.enableDistributedServer || s.assistantEnabled)) deny();
      const grant=await scope.select({address:s.vcpServerUrl,key:s.vcpApiKey,model:a.model,system});
      if (!grant || !grant.protocol || (!stream && grant.protocol.json!==true) ||
          (dedicated ? !scope.privateEndpoint || grant.origin!==scope.privateEndpoint :
            scope.encryptedKeys ? Boolean(s.vcpApiKey) || typeof grant.key!=='string' || !grant.key : grant.key!==s.vcpApiKey) ||
          !Array.isArray(grant.models) || !grant.models.includes(a.model)) deny();
      const {origin,key,protocol}=grant;
      const destination=dedicated ? scope.privateEndpoint : s.vcpServerUrl;
      const baseUrl=normalizeBaseUrl(origin+'/v1');
      if (baseUrl!==origin+'/v1' || (!scope.desktop && !['','/','/v1','/v1/','/v1/chat/completions'].some(path=>destination===origin+path))) deny();
      const contextTokenLimit=number(a.contextTokenLimit,256,Number.MAX_SAFE_INTEGER,true);
      const config={baseUrl,modelId:a.model,contextWindow:Math.min(contextTokenLimit ?? 32768,scope.maxInput ?? Number.MAX_SAFE_INTEGER),temperature:number(a.temperature,0,2)};
      const params={contextTokenLimit,max_tokens:number(a.maxOutputTokens,0,Number.MAX_SAFE_INTEGER,true) || undefined,
        top_p:number(a.top_p,0,2),top_k:number(a.top_k,0,64,true)};
      if (scope.helium) {
        if (params.top_p>1) deny();
        delete params.top_k;
        delete params.contextTokenLimit;
      } else if (scope.desktop) {
        if (params.top_p>1) params.top_p=1;
        delete params.top_k;
        delete params.contextTokenLimit;
      }
      if (dedicated) params.max_tokens=Math.min(params.max_tokens??scope.maxOutput,scope.maxOutput);
      const baseBinding=[policy,origin,a.model,...(grant.keyStamp?[grant.keyStamp]:[])];
      const binding=digest(system?[...baseBinding,system]:baseBinding);
      // Keep existing stream-only queue stamps stable. Credentials and protocol
      // grants are covered by the issuer's policy, mode by the selected preset.
      const preset=digest([binding,config,params,...(stream?[]:['json'])]);
      return {name,binding,preset,config,params,system,key,transport:Object.freeze({...protocol,stream})};
    }
    async function resolve() {
      const {name,preset,binding,config,params,system,key,transport}=await read();
      const base=createModelProfile(config,key,{interrupt:transport.interrupt});
      const fingerprint=digest([key,transport]);
      async function checkSelection() {
        const now=await read();
        if (now.preset!==preset || digest([now.key,now.transport])!==fingerprint) deny();
      }
      const prompt={snapshot:()=>({system:system || undefined}),project:media.project};
      const tools=scope.capabilities?.(config,system);
      const profile=Object.freeze({...base,transport,nativeParams:Object.freeze(params),checkSelection,
        ...(dedicated ? {claimRequest:scope.claimRequest,fixedTools:true,helium:scope.helium===true} : {}),
        ...(scope.desktop ? {fixedTools:true,desktop:true} : {}),
        ...(tools ? {checkAbility:checkSelection,evidence:tools.evidence} : {})});
      return {displayName:(scope.helium || scope.desktop) ? name : undefined,profile,preset,binding,...(tools ? tools.bind(profile,prompt,await tools.prepare?.()) : {prompt})};
    }
    return {policy,resolve,media,review,async register(record) {if(scope.privateEndpoint) return false;return media.register(record,(await read()).binding);}};
  };
}
