import {lstat,readFile} from 'node:fs/promises';
import {join,isAbsolute,resolve} from 'node:path';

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
        value.provider!=='local' || value.routing!=='new' || typeof value.profileId!=='string') invalid();
  } else if (Object.keys(value).length!==2) invalid();
  return Object.freeze(value);
}

// Fail before CDS starts. Missing authority must never silently hand an owned
// catalog to the original writer. E2E switches are interpreted by start.mjs only.
export async function openConfiguredFold(context,env=process.env) {
  const {root}=context;
  const raw=context.localGrant;
  if (env.VCPCHAT_FOLD_LOCAL_GRANT!==undefined) throw Error('FOLD_MODE_MISMATCH');
  const [config,marker,routes,fixture,fixed]=await Promise.all([configuration(root),
    ...['fold-profile','fold-routes','.fold-fixture','fold-s12'].map(name=>stat(join(root,name)))]);
  if (env.VCPCHAT_FOLD_PILOT==='1') {
    if (env!==process.env || config || marker || raw!==undefined) throw Error('FOLD_MODE_MISMATCH');
    const {openIsolatedFold}=await import('./start.mjs');
    return openIsolatedFold(context);
  }
  if (!config?.enabled) {
    if (marker || routes || fixed || env.VCPCHAT_FOLD_HANDOFF!==undefined || raw!==undefined) throw Error('FOLD_REQUIRES_ROUTER');
    return null;
  }
  if (fixture || fixed || Object.keys(env).some(k=>k.toUpperCase().startsWith('VCPCHAT_FOLD_')) ||
      !isAbsolute(env.VCPCHAT_APP_DATA_DIR??'') || resolve(env.VCPCHAT_APP_DATA_DIR)!==resolve(root) ||
      !(await lstat(root)).isDirectory()) throw Error('FOLD_MODE_MISMATCH');
  if (marker || routes) {
    if ((marker && (!marker.isFile() || marker.size!==36 || await readFile(join(root,'fold-profile'),'utf8')!==config.profileId)) ||
        !routes?.isDirectory() || !(await stat(join(root,'fold-routes','routes.json')))?.isFile()) throw Error('LOST_PRODUCT_CATALOG');
  }
  const {localProvider}=await import('./local-provider.mjs');
  const provider=localProvider(raw);
  if (config.profileId!==provider.pin.profileId) throw Error('FOLD_PROFILE_MISMATCH');
  const {openProduct}=await import('./product.mjs');
  return openProduct(context,provider,async()=>{
    try {
      const current=await configuration(root);
      return current?.enabled===true && current.profileId===config.profileId;
    } catch (err) {
      if (err.message==='INVALID_FOLD_CONFIG' || err.code==='ENOENT') return false;
      throw err;
    }
  });
}
