const {app,BrowserWindow,ipcMain,dialog}=require('electron');
const path=require('node:path');
const fs=require('node:fs');
const crypto=require('node:crypto');
const urlMod=require('node:url');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {createRequire}=require('node:module');

const execFileAsync=promisify(execFile);
const IPC_CHANNEL='plugin-manager';
const managerUrl=urlMod.pathToFileURL(path.join(__dirname,'manager.html')).href;

let ipcInstalled=false;
let activeSession=null;
let openPromise=null;
let sessionSeq=0;

function resolveHost(options={}){
 if(options.host && path.isAbsolute(options.host)) return options.host;
 if(options.appRoot && path.isAbsolute(options.appRoot)) return options.appRoot;
 const cliHost=process.argv[4];
 if(cliHost && path.isAbsolute(cliHost)) return cliHost;
 if(app.isReady() || typeof app.getAppPath==='function'){
  try{
   const appPath=app.getAppPath();
   if(appPath && path.isAbsolute(appPath) && fs.existsSync(path.join(appPath,'modules/fold/native/local-plugins.mjs'))) return appPath;
  }catch{}
 }
 return null;
}

function focusWindow(win){
 if(!win || win.isDestroyed()) return;
 if(win.isMinimized()) win.restore();
 win.show();
 win.focus();
}

function ensureIpcHandler(){
 if(ipcInstalled) return;
 ipcInstalled=true;
 ipcMain.handle(IPC_CHANNEL,async(e,op,id)=>{
  const session=activeSession;
  if(!session || session.closed || !session.win || session.win.isDestroyed()) throw Error('Unavailable');
  if(e.sender!==session.win.webContents || e.senderFrame!==session.win.webContents.mainFrame || e.senderFrame.url!==managerUrl) throw Error('Unavailable');
  const {win,root,agentId,host,api,offers}=session;
  const isCurrent=()=>!session.closed && activeSession===session && !win.isDestroyed();
  if(session.busy) throw Error('Unavailable');

  if(op==='market-search'){
   const current=++session.generation;
   const rows=await require('./market.cjs')(id);
   if(!isCurrent() || current!==session.generation) throw Error('STALE_SEARCH');
   offers.clear();
   return rows.map(item=>{const token=crypto.randomUUID();offers.set(token,item);return {...item,token};});
  }

  session.busy=true;
  try{
   if(op==='market-install'){
    const item=offers.get(id);
    if(!item) throw Error('STALE_OFFER');
    const {name,version}=item;
    if(!host || !path.isAbsolute(host)) return '请先配置聊天宿主目录';
    if(!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)||!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw Error('INVALID_OFFER');
    const key=crypto.createHash('sha256').update(name).digest('hex');
    if(fs.existsSync(path.join(root,'pi-packages',key))) return '已有同名包，未覆盖';
    const answer=await dialog.showMessageBox(win,{type:'warning',message:`从 npm 安装 ${name}@${version}？`,detail:'将下载第三方代码和依赖，禁用安装脚本。安装不授予角色权限。插件运行时没有安全沙箱。',buttons:['取消','仅安装'],defaultId:0,cancelId:0});
    if(!isCurrent()) throw Error('CLOSED');
    if(answer.response!==1) return '已取消';
    const {stdout}=await execFileAsync(process.execPath,[path.join(__dirname,'pi-install-worker.mjs'),root,host,name,version],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,timeout:180000});
    if(!isCurrent()) throw Error('CLOSED');
    if(!stdout.trim().endsWith(`INSTALLED ${name} ${version} ${key}`)) throw Error('CHECK_INSTALL');
    return '安装完成，未自动授权';
   }
   if(op==='pi-uninstall'){
    const {inspectPi}=await import('./pi-store.mjs');
    const {uninstallPi}=await import('./pi-uninstall.mjs');
    const {record,recordHash}=await inspectPi(root,id);
    if(!isCurrent()) throw Error('CLOSED');
    const {response}=await dialog.showMessageBox(win,{type:'warning',message:`为所有角色卸载 ${record.name}@${record.version}？`,detail:'撤销全部角色授权并移至隔离目录，不释放磁盘空间。重新安装需要重新授权。',buttons:['取消','全局卸载'],defaultId:0,cancelId:0});
    if(!isCurrent()) throw Error('CLOSED');
    if(response===1) await uninstallPi(root,id,recordHash);
   } else if(op==='pi-enable'||op==='pi-disable'){
    if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id)) throw Error('INVALID_ID');
    const grants=await import('./pi-grants.mjs');
    if(op==='pi-disable') await grants.revokePi(root,id,agentId);
    else{
     const {inspectPi}=await import('../modules/fold/native/pi-access.mjs');
     const {record,recordHash}=await inspectPi(root,id);
     if(!isCurrent()) throw Error('CLOSED');
     const answer=await dialog.showMessageBox(win,{type:'warning',message:'授权给 '+agentId+'？',detail:record.name+'@'+record.version+'\n仅授权可信代码。插件可在加载时执行，无安全沙箱，可能访问本机文件与网络。授权不保证工具兼容或无重名冲突。',buttons:['取消','信任并授权'],defaultId:0,cancelId:0});
     if(!isCurrent()) throw Error('CLOSED');
     if(answer.response===1) await grants.grantPi(root,id,agentId,recordHash);
    }
   } else if(op==='install'){
    const pick=await dialog.showOpenDialog(win,{properties:['openDirectory']});
    if(!isCurrent()) throw Error('CLOSED');
    if(!pick.canceled) await api.installPlugin(root,pick.filePaths[0]);
   } else if(op!=='list'){
    api.assertValidPluginId(id);
    if(op==='disable') await api.disablePlugin(root,id,agentId);
    else if(op==='enable'||op==='uninstall'){
     const enable=op==='enable';
     if(enable && (await api.listPlugins(root)).plugins.some(p=>p.id===id && p.apiVersion==='pi')){
      if(!host || !path.isAbsolute(host)) throw Error('请先指定聊天宿主根目录，再启用 Pi 插件。');
      const loader=path.join(host,'modules/fold/native/local-plugins.mjs');
      try{
       fs.accessSync(loader);
       const dirs=createRequire(loader).resolve.paths('@earendil-works/pi-coding-agent');
       const pkg=dirs.map(d=>path.join(d,'@earendil-works/pi-coding-agent/package.json')).find(p=>fs.existsSync(p));
       if(!pkg || JSON.parse(fs.readFileSync(pkg,'utf8')).version!=='1.12.0') throw Error('SDK');
      }catch{throw Error('聊天宿主缺少插件加载器或 Pi SDK 1.12.0，未授权。请检查宿主目录及依赖。');}
     }
     if(!isCurrent()) throw Error('CLOSED');
     const {response}=await dialog.showMessageBox(win,{type:'warning',buttons:['取消',enable?'信任并启用':'全局卸载'],defaultId:0,cancelId:0,message:enable?`允许 ${agentId} 使用 ${id}？`:`为所有角色卸载 ${id}？`,detail:enable?'插件在宿主进程执行，不受沙箱隔离，可访问本机文件和网络。仅启用可信代码。':'插件将移至隔离目录。'});
     if(!isCurrent()) throw Error('CLOSED');
     if(response===1) await (enable?api.enablePlugin(root,id,agentId):api.uninstallPlugin(root,id));
    } else throw Error('Invalid operation');
   }
   if(!isCurrent()) throw Error('CLOSED');
   const {communityRows}=await import('./community-rows.mjs');
   const [community,listed]=await Promise.all([communityRows(root,agentId),api.listPlugins(root)]);
   if(!isCurrent()) throw Error('CLOSED');
   return {root,agent:agentId,community,plugins:listed.plugins};
  } finally {
   session.busy=false;
  }
 });
}

function cleanupSession(session){
 if(!session || session.closed) return;
 session.closed=true;
 session.offers.clear();
 if(activeSession===session){
  activeSession=null;
  if(ipcInstalled){
   try{ipcMain.removeHandler(IPC_CHANNEL);}catch{}
   ipcInstalled=false;
  }
 }
}

function destroySession(session){
 if(!session) return;
 const win=session.win;
 cleanupSession(session);
 if(win && !win.isDestroyed()){
  try{win.close();}catch{}
  if(!win.isDestroyed()){
   try{win.destroy();}catch{}
  }
 }
}

async function openManager(options={}){
 const {root,agentId,parent}=options||{};
 if(!root || typeof root!=='string' || !path.isAbsolute(root)) throw Error('ABSOLUTE_PROFILE_ROOT required');
 if(!agentId || typeof agentId!=='string') throw Error('AGENT_ID required');

 while(openPromise){
  try{await openPromise;}catch{}
 }

 const normalizedRoot=path.resolve(root);
 const host=resolveHost(options);
 const sameRoot=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;

 if(activeSession && !activeSession.closed && activeSession.win && !activeSession.win.isDestroyed()){
  if(sameRoot(activeSession.root,normalizedRoot) && activeSession.agentId===agentId){
   focusWindow(activeSession.win);
   return activeSession.win;
  }
  const previous=activeSession;
  destroySession(previous);
 }

 const task=(async()=>{
  if(!app.isReady()) await app.whenReady();
  const api=await import('./cli.mjs');
  api.assertValidAgentId(agentId);

  const validParent=parent && typeof parent==='object' && !parent.isDestroyed?.() ? parent : undefined;
  const win=new BrowserWindow({
   width:720,
   height:590,
   ...(validParent ? {parent:validParent} : {}),
   webPreferences:{
    sandbox:true,
    contextIsolation:true,
    nodeIntegration:false,
    preload:path.join(__dirname,'manager-preload.cjs'),
   },
  });

  const session={
   seq:++sessionSeq,
   win,
   root:normalizedRoot,
   agentId,
   host,
   api,
   offers:new Map(),
   generation:0,
   busy:false,
   closed:false,
  };

  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',e=>e.preventDefault());
  win.removeMenu();
  win.on('closed',()=>cleanupSession(session));

  activeSession=session;
  ensureIpcHandler();

  try{
   await win.loadURL(managerUrl);
  }catch(err){
   destroySession(session);
   throw err;
  }
  if(session.closed || win.isDestroyed()) return null;
  focusWindow(win);
  return win;
 })();

 openPromise=task;
 try{
  return await task;
 }finally{
  if(openPromise===task) openPromise=null;
 }
}

module.exports={openManager,openCenter:(root,agentId)=>openManager({root,agentId,host:path.dirname(__dirname)})};

if(require.main===module){
 const [root,agent,host]=process.argv.slice(2);
 if(!root || !path.isAbsolute(root) || !agent) throw Error('electron manager.cjs ABSOLUTE_PROFILE_ROOT AGENT_ID');
 app.on('window-all-closed',()=>app.quit());
 openManager({root,agentId:agent,host}).catch(err=>{console.error(err);app.exit(1);});
}