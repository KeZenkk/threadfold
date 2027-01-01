// Node 24. Independent ProjectForge service (profile-wide multi-workspace by default; no VChat DB conflict).
import {proposeWorkspaces} from './workspace-picker.mjs';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {createHash,randomBytes} from 'node:crypto';
import {readdirSync,readFileSync} from 'node:fs';
import {dirname,join,resolve,relative,isAbsolute,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {mkdir,readFile,writeFile,realpath,rm,stat,rename} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import {createDispatch} from './native/forge-dispatch.mjs';
import {boardRevision,changeBoardTask,reviewRevision,acceptReviewed} from './native/forge-board.mjs';
import {openWorkplan} from './native/forge-workplan.mjs';
import {createRestoreService} from './native/forge-restore.mjs';
import {linkFile,profileLinkFile,hash,sign,validId} from './native/forge-contract.mjs';
import {agentTemplate} from './native/river.mjs';
import {normalizeOriginToBaseUrl} from './native/model-keys.mjs';
const read=async path=>JSON.parse(await readFile(path,'utf8'));
const save=async(path,data)=>{const tmp=path+'.'+randomBytes(6).toString('hex')+'.tmp';try{await writeFile(tmp,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true});await rename(tmp,path);}finally{await rm(tmp,{force:true}).catch(()=>{});}};
const saveNew=(path,data)=>writeFile(path,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true});
const fail=()=>{throw Error('Invalid Forge host configuration or busy state');};
const inside=(a,b)=>{const r=relative(a,b);return r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r);};
function pidAlive(pid){
  if(!Number.isInteger(pid)||pid<=0)return false;
  try{process.kill(pid,0);return true;}catch(e){return e?.code==='EPERM';}
}
const HOST_FOLD_DIR=dirname(fileURLToPath(import.meta.url));
export function computeHostCodeHash(foldDir=HOST_FOLD_DIR){
  const h=createHash('sha256');
  const files=['forge-host.mjs'];
  const nativeDir=join(foldDir,'native');
  for(const name of readdirSync(nativeDir).sort()){
    if(/^forge-.*\.mjs$/.test(name)||name==='river.mjs'||name==='model-keys.mjs')files.push('native/'+name);
  }
  for(const rel of files){
    h.update(rel).update('\0').update(readFileSync(join(foldDir,rel))).update('\0');
  }
  return h.digest('hex').slice(0,24);
}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function waitExit(pid,ms){
  const end=Date.now()+ms;
  while(Date.now()<end){if(!pidAlive(pid))return true;await delay(60);}
  return !pidAlive(pid);
}
async function requestGracefulShutdown(linkPath){
  let cfg;
  try{cfg=await read(linkPath);}catch{return 'no-link';}
  if(cfg?.version!==2||cfg?.mode!=='profile'||!Number.isInteger(cfg.port)||typeof cfg.key!=='string')return 'no-link';
  const body=JSON.stringify({nonce:randomBytes(16).toString('hex'),time:Date.now()});
  try{
    const res=await fetch(`http://127.0.0.1:${cfg.port}/shutdown`,{
      method:'POST',redirect:'error',body,
      headers:{'content-type':'application/json','x-forge':sign(cfg.key,'shutdown:'+body)},
      signal:AbortSignal.timeout(2500),
    });
    if(res.status!==200)return 'unsupported';
    const out=await res.json().catch(()=>null);
    if(out?.error==='pending')return 'pending';
    return out?.ok?'ok':'unsupported';
  }catch{return 'unreachable';}
}
async function claimLock(lock,{codeHash,replaceStale=false,linkPath}={}){
  const record={pid:process.pid,...(codeHash?{codeHash}:{})};
  try{await saveNew(lock,record);}catch(e){
    if(e?.code!=='EEXIST')throw e;
    const old=await read(lock).catch(()=>null);
    if(pidAlive(old?.pid)){
      if(!replaceStale||old.pid===process.pid||(codeHash&&old.codeHash===codeHash))fail();
      const shut=linkPath?await requestGracefulShutdown(linkPath):'no-link';
      if(shut==='pending')fail();
      let exited=shut==='ok'&&await waitExit(old.pid,4000);
      if(!exited&&pidAlive(old.pid)){
        try{process.kill(old.pid,'SIGTERM');}catch{ /* already exited */ }
        exited=await waitExit(old.pid,3000);
      }
      if(!exited)fail();
    }
    await rm(lock,{force:true});
    await saveNew(lock,record);
  }
}
async function binding(root,agent,topic){
  const card=await read(join(root,'Agents',agent,'config.json'));
  const baseUrl=normalizeOriginToBaseUrl((await read(join(root,'settings.json'))).vcpServerUrl);
  if(!baseUrl||!card.model||card.topics.filter(t=>t.id===topic).length!==1) fail();
  return hash(JSON.stringify([agent,topic,baseUrl,card.model,agentTemplate(card.systemPrompt??'',card.name||agent)]));
}
const wsPathKey=p=>process.platform==='win32'?p.toLowerCase():p;
async function collectNewWorkspaces(file,existing){
  let raw;
  try{raw=await read(file);}catch(e){if(e?.code==='ENOENT')return {added:[],skipped:[]};throw e;}
  if(!Array.isArray(raw))fail();
  const aliases=new Set(existing.map(w=>String(w.alias).trim().toLowerCase()));
  const paths=new Set(existing.map(w=>wsPathKey(w.path)));
  const ids=new Set(existing.map(w=>w.id));
  const added=[],skipped=[];
  for(const item of raw){
    const alias=String(item?.alias??'').trim().toLowerCase();
    const target=item?.path;
    if(aliases.has(alias))continue;
    if(!/^[a-z0-9_-]{1,64}$/.test(alias)||typeof target!=='string'||!isAbsolute(target)){skipped.push({alias:alias||null,reason:'invalid_entry'});continue;}
    if(item?.enabled===false){skipped.push({alias,reason:'disabled'});continue;}
    let abs;
    try{
      abs=await realpath(target);
      if(!(await stat(abs)).isDirectory()){skipped.push({alias,reason:'not_directory'});continue;}
    }catch(e){
      skipped.push({alias,reason:e?.code||'unreadable'});
      continue;
    }
    const key=wsPathKey(abs);
    if(paths.has(key)){skipped.push({alias,reason:'duplicate_path'});continue;}
    const id=typeof item?.id==='string'&&validId(item.id)?item.id:'ws_'+hash(alias+':'+abs.toLowerCase()).slice(0,12);
    if(ids.has(id)){skipped.push({alias,reason:'duplicate_id'});continue;}
    aliases.add(alias);paths.add(key);ids.add(id);
    added.push({id,alias,path:abs,enabled:true});
  }
  return {added,skipped};
}
export function createWorkspaceRegistry(initial,dir){
  const list=initial.map(w=>({...w}));
  const file=join(dir,'workspaces.json');
  let queue=Promise.resolve();
  const snapshot=()=>list.map(w=>({...w}));
  const enqueue=fn=>{
    const run=queue.then(fn);
    queue=run.catch(()=>{});
    return run;
  };
  const reload=()=>enqueue(async()=>{
    const {added,skipped}=await collectNewWorkspaces(file,list);
    if(added.length)list.push(...added);
    return {added:added.map(w=>({...w})),skipped,workspaces:snapshot()};
  });
  const register=({path,alias,createDir=false,requireNormalized=false}={})=>enqueue(()=>
    registerLocalWorkspace(list,file,{path,alias,createDir,checkDisk:true,requireNormalized})
  );
  const add=(alias,path)=>enqueue(async()=>{
    if(typeof path!=='string'||!isAbsolute(path))fail();
    await registerLocalWorkspace(list,file,{path,alias,createDir:false,checkDisk:true,requireNormalized:true});
    return snapshot();
  });
  return {add,register,list:snapshot,getActiveWorkspaceId:()=>list[0]?.id??null,reload};
}
async function resolveWorkspaces(entries,dir){
  const file=join(dir,'workspaces.json');
  const raw=entries?.length?entries:(await read(file).catch(e=>{if(e?.code==='ENOENT')return [];throw e;}));
  if(!Array.isArray(raw)||!raw.length)fail();
  const seen=new Set(),list=[];
  for(const item of raw){
    const alias=String(item?.alias??'').trim().toLowerCase();
    const target=item?.path;
    if(!/^[a-z0-9_-]{1,64}$/.test(alias)||seen.has(alias)||typeof target!=='string'||!isAbsolute(target))fail();
    let abs;
    try{
      abs=await realpath(target);
      if(!(await stat(abs)).isDirectory())continue;
    }catch(e){
      if(e?.code==='ENOENT'&&!entries?.length)continue;
      throw e;
    }
    seen.add(alias);
    list.push({id:item.id||'ws_'+hash(alias+':'+abs.toLowerCase()).slice(0,12),alias,path:abs,enabled:item.enabled!==false});
  }
  if(!list.length)fail();
  await save(file,list);
  return list;
}
function parseWorkspacesFlag(arg){
  if(!arg)return [];
  return arg.split(',').map(part=>{
    const eq=part.indexOf('=');
    if(eq<=0||eq===part.length-1)fail();
    return {alias:part.slice(0,eq).trim(),path:part.slice(eq+1).trim(),enabled:true};
  });
}
async function computeBuildDigest(){
  const files=[
    'forge-host.mjs',
    'native/forge-contract.mjs',
    'native/forge-manifest-tools.mjs',
    'native/forge-dispatch.mjs',
    'native/forge-run.mjs',
    'native/forge-client.mjs',
  ];
  const parts=[];
  for(const rel of files){
    const raw=await readFile(join(HOST_FOLD_DIR,rel)).catch(()=>null);
    parts.push(`${rel}:${raw?hash(raw):'missing'}`);
  }
  return hash(parts.join('\n'));
}
async function registerLocalWorkspace(wsList,wsFile,{path:target,alias:rawAlias,createDir=false,checkDisk=false,requireNormalized=false}){
  const pre=msg=>Object.assign(Error(msg),{pfCode:'PF_PREFLIGHT_ERROR'});
  if(typeof target!=='string'||!target.trim()||!isAbsolute(target.trim()))throw pre('CreateWorkspace 需要绝对路径 path');
  const trimmed=target.trim();
  if(checkDisk){
    const disk=await read(wsFile);
    if(JSON.stringify(disk)!==JSON.stringify(wsList))throw Error('WORKSPACE_LIST_CHANGED');
  }
  if(createDir)await mkdir(trimmed,{recursive:true});
  let abs;
  try{
    abs=await realpath(trimmed);
  }catch{
    throw pre(`CreateWorkspace 目标目录不存在: ${trimmed}（如须自动创建请传 createDir=true）`);
  }
  if(requireNormalized&&wsPathKey(abs)!==wsPathKey(target))throw pre(`CreateWorkspace 路径未规范化: ${target}`);
  if(!(await stat(abs)).isDirectory())throw pre(`CreateWorkspace 目标不是目录: ${abs}`);
  const derived=abs.replace(/[\\/]+$/,'').split(/[\\/]/).pop()?.toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'')||'workspace';
  const alias=String(rawAlias??derived).trim().toLowerCase();
  if(!/^[a-z0-9_-]{1,64}$/.test(alias))throw pre(`CreateWorkspace 别名无效: ${alias}（仅支持 a-z 0-9 _ -，长度 1–64）`);
  const byPath=wsList.find(w=>wsPathKey(w.path)===wsPathKey(abs));
  if(byPath){
    if(rawAlias&&byPath.alias!==alias)throw pre(`CreateWorkspace 目录已以别名 ${byPath.alias} 登记: ${abs}`);
    return {workspace:{...byPath},created:false};
  }
  const byAlias=wsList.find(w=>w.alias===alias);
  if(byAlias)throw pre(`CreateWorkspace 别名 ${alias} 已被占用（指向 ${byAlias.path}）`);
  const next=proposeWorkspaces(wsList,{type:'add',alias,path:abs,normalized:true});
  await save(wsFile,next);
  const workspace=next.at(-1);
  wsList.push(workspace);
  return {workspace:{...workspace},created:true};
}
export async function serveWorkspaceForge({serviceDir,workspaces,dir,root,agent='Mingyue',approve,autoApprove=true,allowTodos=true,bash,replaceStale=false,codeHash=computeHostCodeHash()}){
  if(!validId(agent)||![serviceDir,dir,root].every(isAbsolute))fail();
  if(!autoApprove&&typeof approve!=='function')fail();
  await mkdir(dir,{recursive:true,mode:0o700});
  [serviceDir,dir,root]=await Promise.all([serviceDir,dir,root].map(x=>realpath(x)));
  const wsList=await resolveWorkspaces(workspaces,dir);
  const buildDigest=await computeBuildDigest();
  const file=profileLinkFile(root),key=randomBytes(32).toString('hex');
  const lock=join(dir,'host.lock');
  const pf=createRequire(import.meta.url)(join(serviceDir,'ProjectForgeService.js'));
  const stop=new AbortController();
  let dispatch,link,server,workplan,closed=false,queue=Promise.resolve();
  await claimLock(lock,{codeHash,replaceStale,linkPath:file});
  async function close(){
    if(closed)return;closed=true;stop.abort();
    server?.close();server?.closeAllConnections();
    if(link&&await readFile(file,'utf8').catch(()=>null)===link)await rm(file,{force:true});
    await queue.catch(()=>{});
    workplan?.close();
    dispatch?.close();await pf.cleanup();await rm(lock,{force:true});
  }
  try{
    const dbPath=join(dir,'projectforge.db');
    const registry=createWorkspaceRegistry(wsList,dir);
    const reloadWorkspaces=()=>{if(closed)fail();return registry.reload();};
    const workspaceService={list:registry.list,getActiveWorkspaceId:registry.getActiveWorkspaceId};
    pf.initialize({dbPath,config:{BASH_ENABLED:true,PROJECTFORGE_MCP_ALLOW_CREATE_WORKSPACE:true,...(bash?{BASH_EXECUTABLE:bash}:{})},workspaceService});
    if (pf.gui && !pf.gui.getHome && !pf.gui.updateHome) workplan=openWorkplan(dbPath,pf.gui);
    const nativePlan = typeof pf.gui?.getHome === 'function' && typeof pf.gui?.updateHome === 'function';
    // Legacy Forge stores Markdown, returns null for a new project and ignores revision arguments.
    // Keep one source of truth; content stamps survive restarts without a second database.
    function planView(home) {
      if (home === null) home = { sections: {}, mainTopicIds: [] };
      if (!home?.sections || typeof home.sections !== 'object' || Array.isArray(home.sections)) throw Error('工作计划格式异常');
      if (home.versioned) return home;
      const versions = Object.fromEntries(Object.entries(home.sections).map(([key,body]) => [key, hash(JSON.stringify([key,body]))]));
      return { ...home, versions, versioned: true };
    }
    const readPlan = async id => planView(await pf.gui.getHome(id));
    const invoke=async(args,signal,meta={})=>{
      if(String(args?.command??'').trim().toLowerCase()==='createworkspace'){
        const {workspace,created}=await registry.register({
          path:args.path,
          alias:args.alias,
          createDir:args.createDir===true||args.createDir==='true',
        });
        const details={command:'CreateWorkspace',workspace,created,maid:meta?.agent||args.maid||agent};
        return {content:[{type:'text',text:JSON.stringify(details,null,2)}],details};
      }
      const actor=validId(meta?.agent)?meta.agent:null;
      const topic=validId(meta?.topicId)?meta.topicId:null;
      const vcpContext=(actor||topic)?{
        ...(actor?{ownerId:actor,agentId:actor,maid:actor}:{}),
        ...(topic?{topicId:topic,currentTopicId:topic,sessionId:topic}:{}),
      }:undefined;
      return pf.processToolCall(args,vcpContext?{signal,vcpContext}:{signal});
    };
    dispatch=createDispatch({dir,projectId:null,agent,workspace:null,allowTodos,autoApprove,snapshotTransitions:true,approve:approve??(async()=>false),invoke});
    const seen=new Map();
    const restore=createRestoreService(pf.gui,{pf,serviceDir,invoke});
    const guiMethods=new Set(['workspacePickerList','workspacePickerAdd','undoGroupV1','undoEditV1','restoreStatus','changeBoardTask','listProjects','exportReport','getProject','getHome','updateHome','getTimeline','searchHistory','getBatchNodes','getBatchNodesBulk','getNodeDetail','revertFileChange','acceptReviewed','deleteProject','getNodeDiffSymbols','scanWriteImpact']);
    server=createServer(async(req,res)=>{
      const ctl=new AbortController();res.once('close',()=>ctl.abort());
      const signal=AbortSignal.any([ctl.signal,stop.signal,AbortSignal.timeout(210000)]);
      try{
        if(req.url==='/health'&&req.method==='GET'&&!req.headers.origin&&!req.headers.forwarded&&!req.headers['x-forwarded-for']){
          const body=JSON.stringify({ok:!stop.signal.aborted,pid:process.pid,buildDigest,workspaces:registry.list().length});
          res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(body);
          return;
        }
        if((req.url!=='/call'&&req.url!=='/gui'&&req.url!=='/shutdown')||req.method!=='POST'||req.headers.origin||req.headers.forwarded||req.headers['x-forwarded-for'])fail();
        let n=0;const chunks=[];
        for await(const chunk of req){if((n+=chunk.length)>256*1024)fail();chunks.push(chunk);}
        const raw=Buffer.concat(chunks).toString('utf8');
        if(req.url==='/shutdown'){
          if(req.headers['x-forge']!==sign(key,'shutdown:'+raw))fail();
          const {time,nonce}=JSON.parse(raw);
          const now=Date.now();for(const [id,expiry] of seen)if(expiry<now)seen.delete(id);
          if(!Number.isSafeInteger(time)||Math.abs(now-time)>30000||!validId(nonce)||seen.has(nonce)||seen.size>=512)fail();
          seen.set(nonce,time+30000);
          if(stop.signal.aborted||await readFile(file,'utf8')!==link)fail();
          if(dispatch.pending?.()){
            const body=JSON.stringify({ok:false,error:'pending'});
            res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store','X-Forge':sign(key,nonce+':'+body)}).end(body);
            return;
          }
          const body=JSON.stringify({ok:true});
          res.once('finish',()=>{close().catch(()=>{});});
          res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store','X-Forge':sign(key,nonce+':'+body)}).end(body);
          return;
        }
        if(req.url==='/gui'){
          if(req.headers['x-forge']!==sign(key,'gui:'+raw))fail();
          const {time,nonce,method,args=[]}=JSON.parse(raw);
          const now=Date.now();for(const [id,expiry] of seen)if(expiry<now)seen.delete(id);
          if(!Number.isSafeInteger(time)||Math.abs(now-time)>30000||!validId(nonce)||seen.has(nonce)||seen.size>=512||!guiMethods.has(method)||!Array.isArray(args))fail();
          seen.set(nonce,time+30000);
          if(stop.signal.aborted||await readFile(file,'utf8')!==link)fail();
          let out;
          try{
            async function execute() {
              signal.throwIfAborted();
              if (method==='workspacePickerList') return registry.list();
              if (method==='workspacePickerAdd') return registry.add(...args);
              if (method==='restoreStatus') return restore.lookup(args[0]);
              if (method==='undoGroupV1') {
                if (dispatch.pending?.()) throw Error('存在待核实操作，请先核对记录。');
                return restore.group(args[0],signal);
              }
              if (method==='revertFileChange'||method==='undoEditV1') return restore.run(args[0],method==='undoEditV1',signal);
              if (method==='acceptReviewed') return acceptReviewed(pf.gui,...args);
              if (method==='changeBoardTask') {
                if (!allowTodos || dispatch.pending?.()) throw Error('任务写入被禁用或有待核实操作');
                return changeBoardTask({gui:pf.gui,invoke,signal},args[0]);
              }
              if (nativePlan && method==='getHome') return readPlan(args[0]);
              if (nativePlan && method==='updateHome') {
                const [id,key,body,expected]=args;
                const current=await readPlan(id);
                if (expected !== (current.versions[key] ?? 0)) throw Error('本节已被其他窗口修改，请刷新后合并。');
                signal.throwIfAborted();
                return planView(await pf.gui.updateHome(id,key,body,expected));
              }
              const fn=pf.gui?.[method] ?? workplan?.[method];
              if (typeof fn !== 'function') throw Error('当前服务不支持该操作：'+method);
              return fn(...args);
            }
            const serialize=['updateHome','changeBoardTask','deleteProject','acceptReviewed','revertFileChange','undoEditV1','undoGroupV1','restoreStatus'].includes(method);
            const run=serialize ? queue.then(execute) : execute();
            if (serialize) queue=run.catch(()=>{});
            let data=await run;
            if (method==='getProject' && data) {
              data.boardRevision=allowTodos ? boardRevision(data) : null;
              data.reviewRevision=reviewRevision(data);
              if ((workplan || nativePlan) && data.project?.id===args[0]) {
                try { data.workplanSnapshot=workplan ? workplan.snapshot(data.project) : await readPlan(args[0]); }
                catch (error) { data.workplanSnapshot={error:error.message}; }
              }
            }
            if (workplan && method==='listProjects' && args[0]?.includeHome) data=workplan.summaries(data);
            out={ok:true,data};
          }catch(err){
            out={ok:false,error:String(err?.message||err||'GUI call failed').slice(0,1000)};
          }
          signal.throwIfAborted();
          const body=JSON.stringify(out);
          res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store','X-Forge':sign(key,nonce+':'+body)}).end(body);
          return;
        }
        if(req.headers['x-forge']!==sign(key,'request:'+raw))fail();
        const {time,nonce,packet}=JSON.parse(raw);
        const now=Date.now();for(const [id,expiry] of seen)if(expiry<now)seen.delete(id);
        if(!Number.isSafeInteger(time)||Math.abs(now-time)>30000||!validId(nonce)||seen.has(nonce)||seen.size>=512)fail();
        seen.set(nonce,time+30000);
        if(stop.signal.aborted||await readFile(file,'utf8')!==link)fail();
        const run=queue.then(()=>dispatch.call(packet,signal));
        queue=run.catch(()=>{});
        const result=await run;
        if(result.state==='unknown'){const m=/^UNKNOWN ([0-9a-f]{64})/.exec(result.text);console.error('UNRESOLVED:',dispatch.pending()??m?.[1]??'unknown');}
        signal.throwIfAborted();
        const body=JSON.stringify(result);
        res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store','X-Forge':sign(key,nonce+':'+body)}).end(body);
      }catch{if(!res.destroyed&&!res.headersSent)res.writeHead(403).end();}
    });
    server.requestTimeout=10000;server.headersTimeout=8000;server.maxConnections=16;
    await new Promise((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok);});
    await mkdir(join(root,'fold-keys'),{recursive:true,mode:0o700});
    // Port and request key rotate per host. A profile keeps one replay identity.
    const idPath=join(root,'fold-keys','forge-replay-id');
    let replayId;
    try { replayId=await readFile(idPath,'utf8'); }
    catch (err) {
      if(err.code!=='ENOENT')throw err;
      const prior=await readFile(file,'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;});
      replayId=prior ? hash(prior) : randomBytes(32).toString('hex');
      await writeFile(idPath,replayId,{flag:'wx',mode:0o600,flush:true});
    }
    if(!/^[a-f0-9]{64}$/.test(replayId))fail();
    const config={version:2,mode:'profile',port:server.address().port,key,replayId,buildDigest};
    link=JSON.stringify(config);
    await save(file,config);
    return {close,workspaces:wsList,getWorkspaces:registry.list,reloadWorkspaces,pending:dispatch.pending,acknowledge:dispatch.acknowledge,port:config.port,buildDigest};
  }catch(e){await close();throw e;}
}
export async function serveForge({serviceDir,workspace,dir,root,agent,topic,approve,allowTodos=false,bash}){
  if(!validId(agent)||!validId(topic)||typeof approve!=='function'||![serviceDir,workspace,dir,root].every(isAbsolute)) fail();
  await mkdir(dir,{recursive:true,mode:0o700});
  [serviceDir,workspace,dir,root]=await Promise.all([serviceDir,workspace,dir,root].map(x=>realpath(x)));
  if(!(await stat(workspace)).isDirectory()||[dir,root,serviceDir].some(x=>inside(workspace,x)||inside(x,workspace))) fail();
  const stamp=await binding(root,agent,topic);
  const file=linkFile(root,agent,topic), key=randomBytes(32).toString('hex');
  const lock=join(dir,'host.lock'),meta=join(dir,'project.json');
  const pf=createRequire(import.meta.url)(join(serviceDir,'ProjectForgeService.js'));
  const stop=new AbortController();
  let dispatch,link,server,closed=false,inflight;
  await saveNew(lock,{pid:process.pid});
  async function close(){
    if(closed)return;closed=true;stop.abort();
    server?.close();server?.closeAllConnections();
    if(link&&await readFile(file,'utf8').catch(()=>null)===link) await rm(file,{force:true});
    await inflight?.catch(()=>{});
    dispatch?.close();await pf.cleanup();await rm(lock,{force:true});
  }
  try{
    const dbPath=join(dir,'projectforge.db');
    pf.initialize({dbPath,config:{BASH_ENABLED:true,...(bash?{BASH_EXECUTABLE:bash}:{})},workspaceService:{list:()=>[{id:'fold',alias:'fold',path:workspace,enabled:true}]}});
    const invoke=(args,signal)=>pf.processToolCall(args,{signal});
    let spec;
    try{spec=await read(meta);}catch(e){
      if(e.code!=='ENOENT'||await stat(dbPath).catch(err=>{if(err.code!=='ENOENT')throw err;})) fail();
      const created=await invoke({command:'CreateProject',workspace:'fold',name:'Threadfold '+topic,maid:agent});
      spec={projectId:created.details.project.id,agent,topic,workspace};await saveNew(meta,spec);
    }
    const {projectId}=spec;
    if(!validId(projectId)||spec.workspace!==workspace||spec.agent!==agent||spec.topic!==topic)fail();
    const current=await invoke({command:'GetProject',projectId,maid:agent});
    if(await realpath(current.details.project.root)!==workspace)fail();
    const live=async()=>{
      if(stop.signal.aborted||await readFile(file,'utf8')!==link||await binding(root,agent,topic)!==stamp||await realpath(workspace)!==workspace)fail();
    };
    dispatch=createDispatch({dir,agent,workspace,projectId,allowTodos,snapshotTransitions:true,approve:async(p,s)=>{
      if(!await approve(p,s))return false;
      await live();return true;
    },invoke});
    const seen=new Map();
    server=createServer(async(req,res)=>{
      const ctl=new AbortController();res.once('close',()=>ctl.abort());
      const signal=AbortSignal.any([ctl.signal,stop.signal,AbortSignal.timeout(210000)]);
      try{
        if(req.url!=='/call'||req.method!=='POST'||req.headers.origin||req.headers.forwarded||req.headers['x-forwarded-for']||inflight)fail();
        let n=0;const chunks=[];
        for await(const chunk of req){if((n+=chunk.length)>256*1024)fail();chunks.push(chunk);}
        const raw=Buffer.concat(chunks).toString('utf8');
        if(req.headers['x-forge']!==sign(key,'request:'+raw))fail();
        const {time,nonce,packet}=JSON.parse(raw);
        const now=Date.now();for(const [id,expiry] of seen)if(expiry<now)seen.delete(id);
        if(!Number.isSafeInteger(time)||Math.abs(now-time)>30000||!validId(nonce)||seen.has(nonce)||seen.size>=512)fail();
        seen.set(nonce,time+30000);
        await live();if(inflight)fail();
        let result;
        try{inflight=dispatch.call(packet,signal);result=await inflight;}finally{inflight=undefined;}
        if(result.state==='unknown')console.error('UNRESOLVED:',dispatch.pending());
        signal.throwIfAborted();
        const body=JSON.stringify(result);
        res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store','X-Forge':sign(key,nonce+':'+body)}).end(body);
      }catch{if(!res.destroyed&&!res.headersSent)res.writeHead(403).end();}
    });
    server.requestTimeout=10000;server.headersTimeout=8000;server.maxConnections=8;
    await new Promise((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok);});
    const config={version:1,port:server.address().port,key,stamp,projectId};
    await mkdir(join(root,'fold-keys'),{recursive:true,mode:0o700});
    await saveNew(file,config);link=JSON.stringify(config);
    return {close,projectId,pending:dispatch.pending,acknowledge:dispatch.acknowledge};
  }catch(e){await close();throw e;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const args=process.argv.slice(2);
  const wsIdx=args.indexOf('--workspaces');
  if(args.includes('--profile')||wsIdx>=0){
    const [serviceDir,dir,root]=args;
    const rawWs=wsIdx>=0?args[wsIdx+1]:undefined;
    const strict=args.includes('--strict-approval');
    const replaceStale=args.includes('--replace-stale');
    if(strict&&!process.stdin.isTTY)throw Error('--strict-approval requires an interactive terminal.');
    const cli=strict?createInterface({input:process.stdin,output:process.stdout}):null;
    const approve=strict?async(p,signal)=>{
      const code=randomBytes(4).toString('hex');
      console.log(JSON.stringify(p,null,2).replace(/[\u007f-\u009f\p{Cf}\u2028\u2029]/gu,c=>'\\u{'+c.codePointAt(0).toString(16)+'}'));
      const answer=await cli.question(`Unsandboxed. Type ${code} to approve once, otherwise reject: `,{signal});
      return answer===code;
    }:undefined;
    try{
      const host=await serveWorkspaceForge({serviceDir,workspaces:parseWorkspacesFlag(rawWs),dir,root,autoApprove:!strict,allowTodos:true,approve,bash:process.env.BASH_EXECUTABLE,replaceStale});
      const close=()=>{cli?.close();host.close().catch(()=>{process.exitCode=1;});};
      process.once('SIGINT',close);process.once('SIGTERM',close);cli?.once('close',close);
      console.log('Profile Forge ready on 127.0.0.1:'+host.port,'workspaces:',host.workspaces.map(w=>w.alias+'='+w.path).join(', '));
    }catch(e){cli?.close();throw e;}
  }else{
    const [serviceDir,workspace,dir,root,agent,topic,...flags]=args;
    if(!process.stdin.isTTY||flags.some(x=>x!=='--todos'))throw Error('Use: node forge-host.mjs <PF module dir> <private state dir> <desktop profile> --workspaces alias=path[,alias=path]  (or legacy single-topic mode in TTY)');
    const cli=createInterface({input:process.stdin,output:process.stdout});
    const approve=async(p,signal)=>{
      const code=randomBytes(4).toString('hex');
      console.log(JSON.stringify(p,null,2).replace(/[\u007f-\u009f\p{Cf}\u2028\u2029]/gu,c=>'\\u{'+c.codePointAt(0).toString(16)+'}'));
      const answer=await cli.question(`Unsandboxed. Type ${code} to approve once, otherwise reject: `,{signal});
      return answer===code;
    };
    try{
      const host=await serveForge({serviceDir,workspace,dir,root,agent,topic,approve,allowTodos:flags.includes('--todos'),bash:process.env.BASH_EXECUTABLE});
      const close=()=>{cli.close();host.close().catch(()=>{process.exitCode=1;});};
      process.once('SIGINT',close);process.once('SIGTERM',close);cli.once('close',close);
      console.log('Bound',host.projectId,agent,topic,'; stop to revoke.');
      const id=host.pending();
      if(id){const answer=await cli.question(`Unknown operation ${id}. Inspect operations.sqlite, project history and files first. Type reconciled:${id} ONLY after manual reconciliation: `);if(answer===`reconciled:${id}`)host.acknowledge(id);}
    }catch(e){cli.close();throw e;}
  }
}
