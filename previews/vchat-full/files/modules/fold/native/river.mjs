import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isEncryptionUsable, normalizeOriginToBaseUrl } from './model-keys.mjs';
import { isModelId } from '../runtime/model-profile.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const deny = () => { throw Error('FOLD_MODEL_DENIED'); };
const limit = 512 * 1024;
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
  const template = agentTemplate(card.systemPrompt ?? '', card.name || agent);
  const baseUrl = normalizeOriginToBaseUrl(settings.vcpServerUrl);
  const model = card.model;
  if (!baseUrl || !isModelId(model) || !bounded(template,65536)) deny();
  const token = randomBytes(32).toString('base64url');
  const spec = { templateSha256:sha(template), model, historyPairs, ...(todo===true?{todo:true}:{}) };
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
      grant.templateSha256 !== sha(system) || typeof grant.token !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(grant.token) ||
      !valid(grant.port,grant.historyPairs)) deny();
  const { token, port, historyPairs } = grant;
  const url = `http://127.0.0.1:${port}/v1/threadfold/context`;
  return Object.freeze({
    stamp:sha(JSON.stringify(grant)), historyPairs, templateModel:grant.model,
    async snapshot(signal,query,history,engineering=false) {
      const todo=engineering && grant.todo===true;
      signal.throwIfAborted();
      if (!bounded(query,65536)) throw Error('PROMPT_UNAVAILABLE');
      const body = JSON.stringify({version:1, template:system, model:grant.model, query, ...(todo?{todo:true}:{}),
        ...(historyPairs && history?.length ? {history} : {})});
      if (Buffer.byteLength(body)>256*1024) throw Error('PROMPT_UNAVAILABLE');
      const bound = AbortSignal.any([signal,AbortSignal.timeout(48000)]);
      let response;
      try {
        response = await fetch(url, {method:'POST', body, signal:bound, redirect:'error', credentials:'omit',
          headers:{authorization:`Bearer ${token}`, 'content-type':'application/json'}});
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
        if (result?.version!==1 || Object.keys(result).length!==(todo?4:3) ||
            ![result.system,result.optional].every(s=>typeof s==='string' && s.isWellFormed() && !s.includes(token))) throw Error();
        bound.throwIfAborted();
        const {system:role,optional,ticket}=result;
        if(todo && ticket!==null && !(typeof ticket==='string' && /^[a-f0-9]{64}$/.test(ticket)))throw Error();
        if(!todo||!ticket)return {system:role,optional};
        if(role.includes(ticket)||optional.includes(ticket))throw Error();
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
        return {system:role,optional,todo:{
          collect:events=>request({events},AbortSignal.any([signal,AbortSignal.timeout(5500)])),
          close:()=>request({close:true},AbortSignal.timeout(1000)).catch(()=>{}),
        }};
      } catch {
        signal.throwIfAborted();
        throw Error([401,403].includes(response?.status) ? 'FORBIDDEN':'PROMPT_UNAVAILABLE');
      } finally { if (response?.body && !response.bodyUsed) await response.body.cancel().catch(()=>{}); }
    },
  });
}
