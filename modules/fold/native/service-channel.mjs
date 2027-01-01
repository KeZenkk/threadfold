import {serviceFile as leaf,serviceTerm as word,serviceProject as projectId} from '../runtime/tool-cards.mjs';
import {randomUUID} from 'node:crypto';
import {profileRevocation} from '../runtime/model-profile.mjs';

const deny=()=>{throw Error('INVALID_SERVICE_GRANT');};
export const bad=()=>{throw Error('SERVICE_PROTOCOL');};
export const exact=(x,keys)=>x!==null && typeof x==='object' && !Array.isArray(x) && Object.keys(x).length===keys.length && keys.every(k=>Object.hasOwn(x,k));
export const positive=n=>Number.isSafeInteger(n)&&n>0;
const routes=Object.freeze({catalog:[0,'/v1/abilities'],read:[1,'/v1/project/read'],preview:[1,'/v1/project/preview'],lookup:[2,'/v1/rag/lookup']});
const list=(v,test)=>Array.isArray(v)&&v.length>0&&v.length<=16&&new Set(v).size===v.length&&v.every(test);

// Private launcher grant. No URL, tool executable, schema or discovery hook from renderer/model.
export function parseServices(raw,models,review) {
  let row;
  try { row=JSON.parse(raw); } catch { deny(); }
  if(!exact(row,['ports','keys','projectId','files','terms','inkFiles','preview','hops','calls','ms']) ||
    !list(row.ports,p=>positive(p)&&p>=1024&&p<=65535&&!models.some(m=>m.origin===`http://127.0.0.1:${p}`)) || row.ports.length!==3 ||
    !list(row.keys,k=>typeof k==='string'&&/^pjomr-d-[0-9a-f]{32}$/.test(k)) || row.keys.length!==3 ||
    !projectId(row.projectId)||!list(row.files,leaf)||!list(row.terms,word)||
    !Array.isArray(row.inkFiles)||(row.inkFiles.length>0&&!list(row.inkFiles,s=>row.files.includes(s)))||
    typeof row.preview!=='boolean'||(row.preview&&!review)||!positive(row.hops)||row.hops>32||
    !positive(row.calls)||row.calls>64||!positive(row.ms)||row.ms>10000) deny();
  if(row.keys.some(k=>[row.projectId,...row.files,...models.flatMap(m=>m.models??[])].some(v=>v.includes(k)))) deny();
  for(const v of [row.ports,row.keys,row.files,row.terms,row.inkFiles]) Object.freeze(v);
  return Object.freeze(row);
}

async function decode(response) {
  if(response.status!==200 || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get('content-type')??'') ||
    Number(response.headers.get('content-length'))>65536 || !response.body) {
    await response.body?.cancel(); bad();
  }
  const chunks=[];let size=0;
  for await(const chunk of response.body){
    size+=chunk.length;
    if(size>65536) bad();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks)));
}

export function serviceChannel(grant,profile,runSignal) {
  const revoked=profileRevocation(profile);
  async function check(signal) {
    signal.throwIfAborted();
    await profile.checkAbility();
    signal.throwIfAborted();
    profile.authorize(`${profile.config.baseUrl}/chat/completions`);
  }
  return async (op,args,parent=runSignal,deadline,compact=false)=>{
    if(!Object.hasOwn(routes,op)||op==='preview'&&!grant.preview) bad();
    const [i,path]=routes[op],id=randomUUID();
    const timeout=AbortSignal.timeout(grant.ms);
    const signal=AbortSignal.any([runSignal,revoked,parent,timeout]);
    await check(signal);
    signal.throwIfAborted();
    if(deadline && !deadline()) throw Error('REVIEW_EXPIRED');
    try {
      const response=await fetch(`http://127.0.0.1:${grant.ports[i]}${path}`,{
        method:'POST',redirect:'error',credentials:'omit',signal,
        headers:{...(compact&&op==='catalog'?{'x-fold-format':'digest-v1'}:{}),authorization:`Bearer ${grant.keys[i]}`,'content-type':'application/json',accept:'application/json'},
        body:JSON.stringify({v:1,id,op,args})});
      const data=await decode(response);
      if(!exact(data,['v','id','op','result'])||data.v!==1||data.op!==op||data.id!==id||
        /pjomr-(d|s9)-[a-f0-9]{32}/i.test(JSON.stringify(data.result))) bad();
      await check(signal);
      return data.result;
    } catch(error) {
      runSignal.throwIfAborted();revoked.throwIfAborted();parent.throwIfAborted();
      if(timeout.aborted) throw Error('SERVICE_TIMEOUT');
      throw Error(error.message==='SERVICE_PROTOCOL'?'SERVICE_PROTOCOL':'SERVICE_UNAVAILABLE');
    }
  };
}
