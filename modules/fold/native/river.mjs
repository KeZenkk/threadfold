import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isEncryptionUsable, normalizeOriginToBaseUrl } from './model-keys.mjs';
import { isModelId } from '../runtime/model-profile.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const deny = () => { throw Error('FOLD_MODEL_DENIED'); };
import { diaryPack } from './diary.mjs';
const limit = 512 * 1024 + 32 * 1024; // optional diary descriptors
const bounded = (v, max) => typeof v === 'string' && v.length <= max && v.isWellFormed() && !!v.trim();
const valid = (port, pairs) => Number.isInteger(port) && port > 0 && port <= 65535 &&
  Number.isInteger(pairs) && pairs >= 0 && pairs <= 8;
function file(root, agent) {
  if (typeof agent !== 'string' || !/^[a-zA-Z0-9_-]{1,180}$/.test(agent)) deny();
  return join(root, 'fold-keys', `river-${sha(agent)}.key`);
}

// Shares only the desktop's existing template normalization, not the resolved role.
export function agentTemplate(raw, name) {
  if (typeof raw !== 'string' || typeof name !== 'string' || raw.length > 65536 || name.length > 180) deny();
  const value = raw.trim().replaceAll('{{AgentName}}', () => name);
  if (value.length > 65536) deny();
  return value;
}

// Local Electron setup only. Never expose this function via renderer IPC.
export async function provisionRiver(root, storage, agent, port, historyPairs = 0, todo = false) {
  const dest = file(root, agent);
  if (!valid(port, historyPairs) || !isEncryptionUsable(storage)) deny();
  const settings = JSON.parse(await readFile(join(root,'settings.json'),'utf8'));
  const card = JSON.parse(await readFile(join(root,'Agents',agent,'config.json'),'utf8'));

  const baseUrl = normalizeOriginToBaseUrl(settings.vcpServerUrl);
  const model = card.model;
  if (!baseUrl || !isModelId(model)) deny();
  const token = randomBytes(32).toString('base64url');
  const spec = { model, historyPairs, ...(todo===true?{todo:true}:{}) };
  const raw = storage.encryptString(JSON.stringify({version:1, agent, baseUrl, port, token, ...spec}));
  await mkdir(join(root,'fold-keys'), { recursive:true, mode:0o700 });
  const tmp = `${dest}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, raw, {flag:'wx',mode:0o600,flush:true});
    await rename(tmp,dest);
  } finally { await rm(tmp,{force:true}).catch(()=>{}); }
  return { [sha(token)]:spec };
}
export const forgetRiver = (root, agent) => rm(file(root, agent), {force:true});

// The bridge bounds both query code units and serialized request bytes. Keep
// short files intact and share the remaining space across longer documents.
function contextBody(request, files) {
  const encode = query => {
    if (!bounded(query,65536)) return null;
    const body = JSON.stringify({...request,query});
    return Buffer.byteLength(body)<=256*1024 ? body : null;
  };
  if (files?.length) {
    const render = size => {
      const parts = request.query ? [request.query] : [];
      for (const {name,text} of files) {
        if (text===undefined) { parts.push(`[附加图片: ${name}]`); continue; }
        const content = text.length<=size ? text :
          text.slice(0,Math.ceil(size/2)).toWellFormed()+'\n[…]\n'+text.slice(text.length-Math.floor(size/2)).toWellFormed();
        parts.push(`[附加文件: ${name}]\n${content}\n[/附加文件结束: ${name}]`);
      }
      return encode(parts.join('\n\n'));
    };
    let lo=0, hi=Math.max(...files.map(f=>f.text?.length ?? 0));
    const full=render(hi);
    if (full) return full;
    let best=null;
    while (lo<=hi) {
      const mid=Math.floor((lo+hi)/2), body=render(mid);
      if (body) { best=body; lo=mid+1; } else hi=mid-1;
    }
    if (best) return best;
  }
  const body=encode(request.query);
  if (!body) throw Error('PROMPT_UNAVAILABLE');
  return body;
}

// The v1 grant selects the model used by VCP to expand template variables.
// Chat completions select their own model on the same desktop endpoint.
export async function loadRiver(root, storage, agent, {baseUrl,model,system}) {
  const dest = file(root,agent);
  let st;
  try { st = await lstat(dest); } catch (e) { if (e.code === 'ENOENT') return null; deny(); }
  if (!st.isFile() || st.size > 16384 || !isEncryptionUsable(storage)) deny();
  let grant;
  try { grant = JSON.parse(storage.decryptString(await readFile(dest))); } catch { deny(); }
  if (grant?.version !== 1 || grant.agent !== agent || grant.baseUrl !== baseUrl || !isModelId(model) || !isModelId(grant.model) ||
      typeof system !== 'string' || system.length > 65536 || !system.isWellFormed() ||
      typeof grant.token !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(grant.token) ||
      !valid(grant.port,grant.historyPairs)) deny();
  const { token, port, historyPairs } = grant;
  const url = `http://127.0.0.1:${port}/v1/threadfold/context`;
  return Object.freeze({
    stamp:sha(JSON.stringify(grant)), historyPairs, templateModel:grant.model,
    async snapshot(signal,query,history,engineering=false,currentAttachments) {
      const todo=engineering && grant.todo===true;
      signal.throwIfAborted();
      const body = contextBody({version:1, template:system, model:grant.model, query, ...(todo?{todo:true}:{}),
        ...(historyPairs && history?.length ? {history} : {})},currentAttachments);
      const bound = AbortSignal.any([signal,AbortSignal.timeout(48000)]);
      let response;
      try {
        response = await fetch(url, {method:'POST', body, signal:bound, redirect:'error', credentials:'omit',
          headers:{authorization:`Bearer ${token}`, 'content-type':'application/json','x-threadfold-diary':'1','x-threadfold-clock-tail':'1'}});
        if (response.status!==200 || !response.body || Number(response.headers.get('content-length'))>limit ||
            !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw Error();
        const chunks=[];
        let bytes=0;
        for await (const chunk of response.body) {
          bytes+=chunk.byteLength;
          if (bytes>limit) throw Error();
          chunks.push(chunk);
        }
        const result=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
        const diary = result?.diary === undefined ? {} : {diary:diaryPack(result.diary,url,token)};
        if (result?.version!==1) throw Error();
        const {system:role,optional,tail,ticket}=result;
        const hasTail=Object.hasOwn(result,'tail');
        if (Object.keys(result).length!==3+Number(todo)+Object.keys(diary).length+Number(hasTail) ||
            (hasTail && (typeof tail!=='string' || !tail.trim() || tail.length>512)) ||
            ![role,optional,tail ?? ''].every(s=>typeof s==='string' && s.isWellFormed() && !s.includes(token))) throw Error();
        bound.throwIfAborted();
        if(todo && ticket!==null && !(typeof ticket==='string' && /^[a-f0-9]{64}$/.test(ticket)))throw Error();
        const snapshot={system:role,optional,...(hasTail?{tail}:{}),...diary};
        if(!todo||!ticket)return snapshot;
        if(role.includes(ticket)||optional.includes(ticket)||tail?.includes(ticket))throw Error();
        async function request(data,abort){
          const r=await fetch(url+'/todo',{method:'POST',signal:abort,redirect:'error',credentials:'omit',
            headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({version:1,ticket,...data})});
          try{
            if(data.close)return '';
            if(r.status!==200||!r.body||!/^application\/json(?:\s*;|$)/i.test(r.headers.get('content-type')??''))throw Error();
            const buf=[];let size=0;
            for await(const part of r.body){if((size+=part.length)>32768)throw Error();buf.push(part);}
            const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(buf)));
            const d=value?.delta;
            if(value?.version!==1||Object.keys(value).length!==2||typeof d!=='string'||!d.isWellFormed()||d.length>5000||d.includes(ticket)||d.includes(token))throw Error();
            return d;
          }finally{if(r.body&&!r.bodyUsed)await r.body.cancel().catch(()=>{});}
        }
        return {...snapshot,todo:{
          collect:events=>request({events},AbortSignal.any([signal,AbortSignal.timeout(5500)])),
          steering:lines=>{
            const width=Math.max(1,Math.floor(512/lines.length)-1);
            const steering=lines.map(s=>s.trim().slice(0,width)).join('\n').toWellFormed().trim();
            return steering ? request({steering},AbortSignal.any([signal,AbortSignal.timeout(5500)])) : Promise.resolve('');
          },
          close:()=>request({close:true},AbortSignal.timeout(1000)).catch(()=>{}),
        }};
      } catch {
        signal.throwIfAborted();
        throw Error([401,403].includes(response?.status) ? 'FORBIDDEN':'PROMPT_UNAVAILABLE');
      } finally { if (response?.body && !response.bodyUsed) await response.body.cancel().catch(()=>{}); }
    },
  });
}
