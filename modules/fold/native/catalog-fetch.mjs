import { nativeHeaders } from '../runtime/vendor-wire.mjs';
import { isModelId } from '../runtime/model-profile.mjs';
import { normalizeOriginToBaseUrl } from './model-keys.mjs';

export async function fetchCatalog(address,key,mode='openai',request=fetch) {
  const base=normalizeOriginToBaseUrl(address);
  if(!base || !['openai','gemini','anthropic'].includes(mode)) throw Error('CATALOG_CONFIG');
  const google=mode==='gemini', claude=mode==='anthropic';
  const url=new URL(google ? '/v1beta/models' : '/v1/models',base);
  const headers=key?nativeHeaders(mode==='openai'?undefined:mode,'Bearer '+key):claude?{'anthropic-version':'2023-06-01'}:{};
  const signal=AbortSignal.timeout(30000);
  const models=new Map(), tokens=new Set();
  for (;;) {
    const r=await request(url.href,{headers,redirect:'manual',credentials:'omit',signal});
    if(!r.ok){await r.body?.cancel();throw Error('CATALOG_HTTP_'+r.status);}
    const page=await r.json();
    const rows=google?page?.models:page?.data;
    if(!Array.isArray(rows))throw Error('CATALOG_FORMAT');
    for (const m of rows){
      if(google && Array.isArray(m?.supportedGenerationMethods) && !m.supportedGenerationMethods.includes('generateContent')) continue;
      const id=google ? m?.name?.replace?.(/^models\//,'') : m?.id;
      if(!isModelId(id) || (key&&id.includes(key))) continue;
      const label=google ? m.displayName : claude ? m.display_name : m.name;
      const provider=google?'Google':claude?'Anthropic':m.owned_by??m.provider;
      const clean=s=>typeof s==='string'&&(!key||!s.includes(key))?s:undefined;
      models.set(id,mode==='openai'?m:{id,name:clean(label)??id,owned_by:clean(provider)});
    }
    const next=google?page.nextPageToken:claude && page.has_more?page.last_id:null;
    if(!next && !(claude && page.has_more))break;
    if(typeof next!=='string'||!next||tokens.has(next))throw Error('CATALOG_FORMAT');
    tokens.add(next);
    url.searchParams.set(google?'pageToken':'after_id',next);
  }
  return [...models.values()];
}
