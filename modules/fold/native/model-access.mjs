import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {createModelProfile,normalizeBaseUrl,isModelId} from '../runtime/model-profile.mjs';
import {normalizeCompactionThresholds} from '../runtime/compact.mjs';
import {attachments} from './attachments.mjs';
import {agentTemplate} from './river.mjs';

export const deny=()=>{throw Error('FOLD_MODEL_DENIED');};
export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function json(file) {
  if (!(await lstat(file)).isFile()) deny();
  return JSON.parse(await readFile(file,'utf8'));
}
// Desktop gateways can define their own effort names. Keep the generic profile enum unchanged.
function desktopEffort(agent) {
  if (!Array.isArray(agent.foldEffortPresets)) return;
  const preset = agent.foldEffortPresets.find(p => p?.model === agent.model);
  if (!preset || preset.mode === 'default') return;
  const value = preset.mode === 'off' ? preset.off :
    preset.mode === 'set' && Number.isInteger(preset.selected) && Array.isArray(preset.levels)
      ? preset.levels[preset.selected]?.value : undefined;
  if (typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,32}$/.test(value)) return value;
  // Incomplete saved previews from older editors must not prevent normal chat.
}
function number(value,min,max,integer=false) {
  if (value==null || value==='') return undefined;
  if (typeof value==='string' && /^(?:\d+\.?\d*|\.\d+)$/.test(value)) value=Number(value);
  if (!Number.isFinite(value) || value<min || value>max || (integer&&!Number.isSafeInteger(value))) deny();
  return value;
}
function ratioPercent(value) {
  if (value==null || value==='') return undefined;
  const n = typeof value==='string' ? Number(value.trim()) : value;
  return Number.isFinite(n) && n > 0 ? n / 100 : undefined;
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
      // Desktop defaults to Responses; only explicit Chat overrides are persisted.
      const chatModels=scope.desktop && a.foldChatModels!==undefined ? a.foldChatModels : [];
      if (!Array.isArray(chatModels) || !chatModels.every(id=>typeof id==='string')) deny();
      const table = scope.desktop ? a.foldNativeProtocols ?? {} : {};
      if (!table || typeof table !== 'object' || Array.isArray(table)) deny();
      const nativeApi = Object.hasOwn(table, a.model) ? table[a.model] : undefined;
      if (nativeApi !== undefined && !['gemini','anthropic'].includes(nativeApi)) deny();
      const chatOverride=!nativeApi && chatModels.includes(a.model);
      const effort=scope.desktop ? desktopEffort(a) : undefined;
      const raw=a.systemPrompt ?? '',name=a.name || topic.ownerId;
      const system=agentTemplate(raw,name);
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
      // Paired desktop sessions keep their v1 replay identity when switching chat models.
      // The actual model remains in config/preset for the full lifetime of a Run.
      const replayScope=scope.desktop ? (grant.river?.templateModel ?? 'desktop-endpoint-v1') : a.model;
      // Desktop conversations belong to the role and topic, not to a specific
      // endpoint, model, prompt or replay stamp. Per-run selection remains pinned by preset.
      const baseBinding=scope.desktop ? [policy] : [policy,origin,replayScope,...(grant.keyStamp?[grant.keyStamp]:[])];
      const editable=scope.desktop && !!grant.river;
      const binding=scope.desktop ? digest([policy]) : digest(!system ? baseBinding : [...baseBinding,system]);
      const legacyBinding=editable && system ? digest([...baseBinding,system]) : undefined;
      // Keep existing stream-only queue stamps stable. Credentials and protocol
      // grants are covered by the issuer's policy, mode by the selected preset.
      const preset=digest([binding,...(editable?['card',system]:[]),config,params,...(effort ? ['effort',effort] : []),...(nativeApi ? ['native',nativeApi] : chatOverride?['chat-completions']:[]),...(stream?[]:['json']),...(grant.archive?['archive',grant.archive]:[]),...(grant.forge?.mode==='profile'?['connection',grant.forge.stamp]:[])]);
      const semanticBatchCompact=scope.desktop && (s.foldSemanticBatchCompact===true || grant.semanticBatchCompact===true);
      const compactThresholds=scope.desktop ? Object.freeze(normalizeCompactionThresholds({
        pressureRatio:ratioPercent(s.foldCompactPressurePercent),
        urgentRatio:ratioPercent(s.foldCompactUrgentPercent),
      })) : undefined;
      return {name,binding,legacyBinding,preset,config,params,effort,system,key,river:grant.river,forge:grant.forge,archive:grant.archive,semanticBatchCompact,compactThresholds,transport:Object.freeze({...protocol,stream}),nativeApi,responses:scope.desktop===true && !nativeApi && !chatOverride};
    }
    async function resolve() {
      const {name,preset,binding,legacyBinding,config,params,effort,system,key,transport,river,forge,archive,semanticBatchCompact,compactThresholds,responses,nativeApi}=await read();
      const base=createModelProfile(config,key,{interrupt:transport.interrupt,responses,nativeApi,nativeStream:transport.stream});
      const fingerprint=digest([key,transport]);
      async function checkSelection() {
        const now=await read();
        if (now.preset!==preset || digest([now.key,now.transport])!==fingerprint) deny();
      }
      const prompt={snapshot:()=>({system:system || undefined}),project:media.project};
      const tools=scope.capabilities?.(config,system,river,forge,archive);
      const profile=Object.freeze({...base,transport,nativeParams:Object.freeze(params),checkSelection,
        ...(dedicated ? {claimRequest:scope.claimRequest,fixedTools:true,helium:scope.helium===true} : {}),
        ...(scope.desktop ? {desktop:true,desktopEffort:effort,...(semanticBatchCompact?{semanticBatchCompact:true}:{}),...(compactThresholds?{compactThresholds}:{})} : {}),
        ...(tools ? {checkAbility:checkSelection,evidence:tools.evidence} : {})});
      return {displayName:(scope.helium || scope.desktop) ? name : undefined,profile,preset,binding,legacyBinding,...(tools ? tools.bind(profile,prompt,await tools.prepare?.()) : {prompt})};
    }
    return {policy,resolve,media,review,async register(record) {if(scope.privateEndpoint) return false;return media.register(record,(await read()).binding);}};
  };
}
