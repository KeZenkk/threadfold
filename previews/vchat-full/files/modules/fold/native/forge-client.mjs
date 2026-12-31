import {randomUUID} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {hash,linkFile,profileLinkFile,sign,validId} from './forge-contract.mjs';
const deny=()=>{throw Error('FOLD_MODEL_DENIED');};
async function readJson(file){
  let st;
  try{st=await lstat(file);}catch(e){if(e.code==='ENOENT')return null;deny();}
  if(!st.isFile()||st.size>4096)deny();
  return await readFile(file,'utf8');
}
export async function loadForge(root,{ownerId,topicId},{baseUrl,model,system}){
  let raw=await readJson(profileLinkFile(root)),profileMode=false;
  if(raw!==null){
    profileMode=true;
  }else{
    raw=await readJson(linkFile(root,ownerId,topicId));
    if(raw===null)return null;
  }
  const {version,mode,port,key,stamp,projectId,replayId}=JSON.parse(raw);
  if(profileMode && replayId!==undefined && (typeof replayId!=='string'||!/^[a-f0-9]{64}$/.test(replayId)))deny();
  if(!Number.isInteger(port)||port<1||port>65535||typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key))deny();
  if(profileMode){
    if(version!==2||mode!=='profile')deny();
  }else{
    if(version!==1||!validId(projectId)||stamp!==hash(JSON.stringify([ownerId,topicId,baseUrl,model,system])))deny();
  }
  return Object.freeze({mode:profileMode?'profile':'single',agent:ownerId,stamp:hash(raw),replayStamp:profileMode ? replayId??hash(raw) : hash(raw),projectId:profileMode?null:projectId,async call(packet,signal){
    signal.throwIfAborted();
    const nonce=randomUUID();
    const outbound=profileMode?{...packet,agent:ownerId,...(validId(topicId)?{topicId}:{})}:packet;
    const body=JSON.stringify({nonce,time:Date.now(),packet:outbound});
    if(Buffer.byteLength(body)>256*1024)deny();
    const response=await fetch(`http://127.0.0.1:${port}/call`,{method:'POST',signal,redirect:'error',credentials:'omit',body,
      headers:{'content-type':'application/json','x-forge':sign(key,'request:'+body)}});
    try{
      if(response.status!==200||!response.body)deny();
      const chunks=[];let size=0;
      for await(const chunk of response.body){if((size+=chunk.length)>400000)deny();chunks.push(chunk);}
      const text=Buffer.concat(chunks).toString('utf8');
      if(sign(key,nonce+':'+text)!==response.headers.get('x-forge')||text.includes(key))deny();
      const ret=JSON.parse(text);
      if(!['returned','failed','unknown','denied'].includes(ret.state)||typeof ret.text!=='string'||!ret.text.trim()||Buffer.byteLength(ret.text)>65536)deny();
      const e=ret.entered;
      const validEntered=e!==undefined&&packet.name==='forge_update_todos'&&ret.state==='returned'&&Number.isSafeInteger(e?.seq)&&e.seq>=1&&
        String(e.seq)===packet.args.doing?.trim().replace(/^#/,'')&&typeof e.title==='string'&&!!e.title.trim()&&e.title.length<=384;
      if(e!==undefined&&!validEntered){
        if(!profileMode)deny();
        delete ret.entered;
      }
      signal.throwIfAborted();
      if(ret.proof!==undefined){
        const p=ret.proof,positive=x=>Number.isSafeInteger(x)&&x>0;
        const allowedKeys=profileMode?['projectId','exit','batch','node','active','todos','done']:['exit','batch','node','active','todos','done'];
        const badProof=!p||Object.getPrototypeOf(p)!==Object.prototype||Object.keys(p).some(k=>!allowedKeys.includes(k))||
          ('projectId' in p&&!validId(p.projectId))||
          [['node',/^n[1-9]\d{0,15}$/],['batch',/^b[1-9]\d{0,15}$/]].some(([k,pattern])=>k in p&&(typeof p[k]!=='string'||!pattern.test(p[k])))||
          ('exit' in p&&(packet.name!=='forge_bash'||!Number.isSafeInteger(p.exit)))||
          (('todos' in p||'done' in p||'active' in p)&&(!['forge_get_project','forge_update_todos'].includes(packet.name)||ret.state!=='returned'||
            !(p.active===null||positive(p.active))||!Array.isArray(p.todos)||p.todos.length>32||
            !p.todos.every(x=>Array.isArray(x)&&x.length===2&&positive(x[0])&&['pending','doing','done','blocked'].includes(x[1]))||
            !Array.isArray(p.done)||p.done.length>32||!p.done.every(id=>packet.name==='forge_update_todos'&&p.todos.some(x=>x[0]===id&&x[1]==='done'))));
        if(badProof){
          if(!profileMode)deny();
          delete ret.proof;
        }
      }
      return ret;
    }finally{if(response.body&&!response.bodyUsed)await response.body.cancel().catch(()=>{});}
  }});
}

