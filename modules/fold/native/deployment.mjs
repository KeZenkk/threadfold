import {tmpdir} from 'node:os';
import {dirname,basename,join,isAbsolute,resolve} from 'node:path';
import {realpath,lstat,readFile} from 'node:fs/promises';


// No backend dependencies on the disabled path. This file is main-process only.
async function stat(file) {
  try { return await lstat(file); }
  catch (e) { if (e.code!=='ENOENT') throw e; return null; }
}
async function configuration(root) {
  const file=join(root,'fold-runtime.json'),s=await stat(file);
  if (!s) return null;
  const invalid=()=>{throw Error('INVALID_FOLD_CONFIG');};
  if (!s.isFile() || s.size>1024) invalid();
  const raw=await readFile(file,'utf8');
  let value;
  try {value=JSON.parse(raw);} catch {invalid();}
  if (value?.version!==1 || typeof value.enabled!=='boolean') invalid();
  if (value.enabled) {
    if (Object.keys(value).sort().join(' ')!=='enabled profileId provider routing version' ||
        !['local','experience','helium','helium-daily','desktop'].includes(value.provider) || value.routing!=='new' || typeof value.profileId!=='string') invalid();
  } else if (Object.keys(value).length!==2) invalid();
  return Object.freeze(value);
}

// Fail before CDS starts. Missing authority must never silently hand an owned
// catalog to the original writer. E2E switches are interpreted by start.mjs only.
export async function openConfiguredFold(context,env=process.env) {
  if (context.heliumGrant===undefined) return open(context,env);
  const {consumeHeliumGrant}=await import('./helium-provider.mjs');
  const dedicated=consumeHeliumGrant(context.heliumGrant);
  try { return await open(context,env,dedicated); }
  catch (error) { dedicated.dispose(); throw error; }
}

async function open(context,env,dedicated) {
  const {root}=context;
  const raw=context.localGrant, trial=context.experienceGrant;
  if (env.VCPCHAT_FOLD_LOCAL_GRANT!==undefined || env.VCPCHAT_FOLD_EXPERIENCE_GRANT!==undefined ||
      (trial!==undefined && (raw!==undefined || env.VCPCHAT_FOLD_PILOT!==undefined))) throw Error('FOLD_MODE_MISMATCH');
  const [config,marker,routes,fixture,fixed]=await Promise.all([configuration(root),
    ...['fold-profile','fold-routes','.fold-fixture','fold-s12'].map(name=>stat(join(root,name)))]);
  const daily=config?.provider==='helium-daily';
  const desktop=config?.provider==='desktop';
  const helium=daily || config?.provider==='helium';
  if(desktop && (dedicated || trial!==undefined || raw!==undefined || env.VCPCHAT_FOLD_PILOT!==undefined)) throw Error('FOLD_MODE_MISMATCH');
  if(daily!==!!dedicated?.pin.daily)throw Error('FOLD_MODE_MISMATCH');
  if(daily) {
    const {default:profiles}=await import('./daily-profile.cjs');
    const {policy}=profiles.inspect(root,env);
    if(policy.profileId!==dedicated.pin.profileId || policy.serviceId!==dedicated.pin.serviceId)throw Error('FOLD_PROFILE_MISMATCH');
  }
  if (helium!==!!dedicated || (helium && (trial!==undefined || raw!==undefined || env.VCPCHAT_FOLD_PILOT!==undefined)))
    throw Error('FOLD_MODE_MISMATCH');
  if (env.VCPCHAT_FOLD_PILOT==='1') {
    if (env!==process.env || config || marker || raw!==undefined) throw Error('FOLD_MODE_MISMATCH');
    const {openIsolatedFold}=await import('./start.mjs');
    return openIsolatedFold(context);
  }
  if (!config?.enabled) {
    if (marker || routes || fixed || trial!==undefined || env.VCPCHAT_FOLD_HANDOFF!==undefined || raw!==undefined) throw Error('FOLD_REQUIRES_ROUTER');
    return null;
  }
  if (fixture || fixed || Object.keys(env).some(k=>k.toUpperCase().startsWith('VCPCHAT_FOLD_')) ||
      !isAbsolute(env.VCPCHAT_APP_DATA_DIR??'') || resolve(env.VCPCHAT_APP_DATA_DIR)!==resolve(root) ||
      !(await lstat(root)).isDirectory()) throw Error('FOLD_MODE_MISMATCH');
  if (marker || routes) {
    if ((marker && (!marker.isFile() || marker.size!==36 || await readFile(join(root,'fold-profile'),'utf8')!==config.profileId)) ||
        !routes?.isDirectory() || !(await stat(join(root,'fold-routes','routes.json')))?.isFile()) throw Error('LOST_PRODUCT_CATALOG');
  }
  const experience=helium || config.provider==='experience';
  if ((experience || desktop) ? raw!==undefined : trial!==undefined) throw Error('FOLD_MODE_MISMATCH');
  if (experience && !daily && (dirname(await realpath(root))!==await realpath(tmpdir()) ||
      !(helium ? /^vcpchat-e2-[a-zA-Z0-9]{6}$/ : /^vcpchat-e1-[a-zA-Z0-9]{6}$/).test(basename(root)))) throw Error('FOLD_MODE_MISMATCH');
  if (experience) {
    const settings=join(root,'settings.json');
    if (!(await stat(settings))?.isFile()) throw Error('INVALID_EXPERIENCE_CONFIG');
    const s=JSON.parse(await readFile(settings,'utf8'));
    if (!s || s.vcpServerUrl || s.vcpApiKey || s.enableVcpToolInjection || s.enableDistributedServer || s.assistantEnabled)
      throw Error('INVALID_EXPERIENCE_CONFIG');
  }
  const provider=dedicated ?? (desktop
    ? await (await import('./desktop-provider.mjs')).desktopProvider(root,{
        safeStorage:context.safeStorage,
        flowForTopic:context.flowForTopic,
        urlFetchOptions:context.urlFetchOptions,
        webSearchOptions:context.webSearchOptions,
        retryTransient:context.retryTransient,
        tavernGuidance:context.tavernGuidance, observeTavern:context.observeTavern,
      })
    : experience
    ? (await import('./experience-provider.mjs')).experienceProvider(trial)
    : (await import('./local-provider.mjs')).localProvider(raw));
  if (config.profileId!==provider.pin.profileId) throw Error('FOLD_PROFILE_MISMATCH');
  const {openProduct}=await import('./product.mjs');
  const {app,getWindow,composerDraftStore}=context;
  return openProduct({root,app,getWindow,composerDraftStore,flowForTopic:desktop ? context.flowForTopic : undefined},provider,async()=>{
    try {
      const current=await configuration(root);
      return current?.enabled===true && current.profileId===config.profileId && current.provider===config.provider;
    } catch (err) {
      if (err.message==='INVALID_FOLD_CONFIG' || err.code==='ENOENT') return false;
      throw err;
    }
  });
}
