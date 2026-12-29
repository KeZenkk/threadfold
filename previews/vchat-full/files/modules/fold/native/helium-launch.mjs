import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mainFrameGuard} from './host.mjs';
import {openConfiguredFold} from './deployment.mjs';
import {HELIUM_MODEL,HELIUM_ORIGIN,heliumPolicy,sealHeliumGrant,sealDailyGrant} from './helium-provider.mjs';

const page=new URL('./helium-entry.html',import.meta.url);
const failure=()=>Error('INVALID_HELIUM_LAUNCH');
let started=false;

// Only the dedicated interactive desktop may reveal an authenticated page.
function prompt({BrowserWindow,session,screen,safeStorage},policy,signal,desktop) {
  const interactive=desktop?.interactive===true;
  const displays=screen.getAllDisplays().filter(d=>d.id!==screen.getPrimaryDisplay().id &&
    d.size.width===2560 && d.size.height===1440 && d.scaleFactor===1);
  if(displays.length!==1 || signal.aborted || !safeStorage.isEncryptionAvailable()) throw failure();
  const {x,y}=displays[0].workArea;
  const isolated=session.fromPartition('helium-'+randomUUID(),{cache:false});
  isolated.setPermissionRequestHandler((_,__,reply)=>reply(false));
  isolated.setPermissionCheckHandler(()=>false);
  isolated.webRequest.onBeforeRequest((details,reply)=>reply({cancel:details.url!==page.href || details.resourceType!=='mainFrame'}));
  const win=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,x:x+100,y:y+100,width:520,height:380,
    autoHideMenuBar:true,resizable:false,...(interactive?{movable:false,maximizable:false,fullscreenable:false,minimizable:false,height:430}:{}),webPreferences:{session:isolated,preload:fileURLToPath(new URL('./helium-entry.cjs',import.meta.url)),
      sandbox:true,contextIsolation:true,nodeIntegration:false,devTools:false,spellcheck:false,webSecurity:true,webviewTag:false}});
  const wc=win.webContents,channel=wc.ipc;
  const trusted=mainFrameGuard(()=>win,page.href);
  return new Promise((accept,reject)=>{
    let settled=false,ready=false;
    const timer=setTimeout(cancel,interactive?300000:90000);
    function finish(ticket){
      if(settled){ticket?.revoke();return;}
      settled=true;clearTimeout(timer);
      signal.removeEventListener('abort',cancel);
      channel.removeListener('helium:submit',submit);
      if(!win.isDestroyed())win.destroy();
      if(ticket)accept(ticket);else reject(failure());
    }
    function cancel(){finish();}
    function submit(event,bytes){
      let ticket;
      try {
        if(ready && !settled && !signal.aborted && trusted(event) && bytes instanceof Uint8Array){
          const token=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
          ticket=desktop?.daily ? sealDailyGrant(desktop.daily,token,safeStorage) : sealHeliumGrant(policy,token,safeStorage);
        }
      }catch{
        // A credential boundary must not propagate storage or token errors.
        ticket=undefined;
      }finally{if(bytes instanceof Uint8Array)bytes.fill(0);}
      finish(ticket);
    }
    signal.addEventListener('abort',cancel,{once:true});
    win.once('closed',cancel);
    if(!interactive){win.once('show',cancel);win.once('focus',cancel);}
    wc.once('render-process-gone',cancel);wc.once('preload-error',cancel);
    // Opt out of the desktop shell's deferred HTTP popup policy.
    wc.__vcpOwnWindowOpenHandler=true;
    wc.setAudioMuted(true);wc.setWindowOpenHandler(()=>({action:'deny'}));
    wc.on('will-navigate',event=>{event.preventDefault();cancel();});
    if(!desktop || interactive)channel.once('helium:submit',submit);
    win.loadURL(page.href).then(()=>{
      if(settled)return;
      if(wc.getURL()!==page.href || win.isVisible() || win.isFocusable())return cancel();
      desktop?.page(wc,policy,HELIUM_ORIGIN,HELIUM_MODEL);
      if(desktop && !interactive){
        // No renderer input, scope IPC or transport authority during self-check.
        const ticket=sealHeliumGrant(policy,Buffer.from('synthetic-'+randomUUID()),safeStorage,true);
        finish(ticket);
        return;
      }
      ready=true;
      wc.send('helium:scope',`${HELIUM_ORIGIN}/v1 · ${HELIUM_MODEL} · 最多 ${policy.maxRequests} 次请求，每次输入估算 ${policy.maxInput}，输出上限 ${policy.maxOutput}。${desktop?.daily?' 日用档案：本机保留聊天，不保存令牌。授权相同时续接已完成记录，换令牌不回传旧记录。5 分钟内确认。':interactive?' 5 分钟内确认，首次发送才计费。关闭体验后清除临时聊天。':''}`);
      if(interactive)desktop.presentEntry(win);
    }).catch(cancel);
  });
}

// Called only by an explicitly trusted trial bootstrap. Never interpret a switch,
// renderer payload or environment variable as permission to create a grant.
export async function launchHeliumTrial(context,policy) {
  if(process.platform!=='win32' || process.type!=='browser' || started)throw failure();
  const electron=createRequire(import.meta.url)('electron');
  const {app,root,getWindow,composerDraftStore}=context;
  if(app!==electron.app || !app.isReady() || app.isPackaged || root!==app.getPath('userData') ||
     root!==process.env.VCPCHAT_APP_DATA_DIR ||
     Object.keys(process.env).some(k=>k.toUpperCase().startsWith('VCPCHAT_FOLD_')))throw failure();
  const fixed=heliumPolicy(policy);
  const daily=context.desktop?.daily;
  if(daily){
    const profiles=createRequire(import.meta.url)('./daily-profile.cjs');
    if(context.desktop.interactive!==true || daily.root!==root ||
       JSON.stringify(profiles.inspect(root,process.env))!==JSON.stringify(daily) ||
       Object.keys(fixed).some(k=>fixed[k]!==daily.policy[k]))throw failure();
  }else if(dirname(root)!==resolve(tmpdir()) || !/^vcpchat-e2-[a-zA-Z0-9]{6}$/.test(basename(root)))throw failure();
  started=true;
  const life=new AbortController();
  let ticket;
  function revoke(){
    app.removeListener('before-quit',revoke);process.removeListener('exit',revoke);
    life.abort();ticket?.revoke();
  }
  app.once('before-quit',revoke);process.once('exit',revoke);
  try{
    ticket=await prompt(electron,fixed,life.signal,context.desktop);
    context.desktop?.sealed();
    if(life.signal.aborted)throw failure();
    const host=await openConfiguredFold({app,root,getWindow,composerDraftStore,heliumGrant:ticket});
    if(life.signal.aborted){await host.drain();throw failure();}
    if(context.desktop){
      try{await context.desktop.provision(root,host,context.agentConfigManager);}
      catch(error){await host.drain();throw error;}
    }
    // Until provision succeeds, quit still cancels the prompt. Thereafter the
    // daily product's successful drain disposes the grant; process exit is a backstop.
    if(daily)app.removeListener('before-quit',revoke);
    return host;
  }catch(error){revoke();throw error;}
}
