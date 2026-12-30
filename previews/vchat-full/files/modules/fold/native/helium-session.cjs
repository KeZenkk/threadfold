'use strict';
const {app,dialog,BrowserWindow,session,screen,globalShortcut,shell,Notification}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const desktop=require('./helium-desktop.cjs');
const {project,check,fixed}=desktop;
const root=process.env.VCPCHAT_APP_DATA_DIR;
const step=s=>process.stdout.write('HELIUM_CHECK:'+s+'\n');
function stop(reason='denied'){
  step(reason);
  app.exit(78);
  throw Error('HELIUM_PREFLIGHT_STOP');
}
module.exports=function boot(interactive,daily=false){
  check(typeof interactive==='boolean' && typeof daily==='boolean' && (!daily || interactive));
  const {TLSSocket}=require('node:tls');
  check(process.type==='browser' && !app.isPackaged && !app.isReady() && process.platform==='win32');
  const {file,args}=(daily?desktop.dailyPlan:interactive?desktop.interactivePlan:desktop.plan)(root,process.env,[]);
  check(process.execPath.toLowerCase()===file.toLowerCase() && process.cwd()===project &&
    JSON.stringify(process.argv.slice(1))===JSON.stringify(args));
  check(!Object.keys(process.env).some(k=>/^VCPCHAT_(?!APP_DATA_DIR$)|^NODE_OPTIONS$|^ELECTRON_RUN_AS_NODE$/i.test(k)));
  app.setAppPath(project);
  for(const key of ['userData','sessionData','logs','crashDumps'])app.setPath(key,root);
  check(!app.commandLine.hasSwitch('remote-debugging-port') && !app.commandLine.hasSwitch('remote-debugging-pipe'));
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND');
  app.commandLine.appendSwitch('disable-component-update');
  if(!daily)check(!['Agents','UserData','settings.json','fold-runtime.json','fold-routes','fold-profile'].some(n=>fs.existsSync(path.join(root,n))));
  const profiles=daily && require('./daily-profile.cjs');
  if(daily)process.once('exit',profiles.acquire(root,process.env));
  const record=daily ? profiles.inspect(root,process.env) : undefined;
  const policy=record?.policy ?? desktop.prepare(root);
  const deny=()=>stop();
  let screenId,windows=0,closed=0,cdsPort,service,rendered,quitting=false,provisioned=false;
  const target=()=>{
    const d=desktop.secondary(screen.getAllDisplays(),screen.getPrimaryDisplay().id);
    check(screenId===undefined || d.id===screenId);
    return d;
  };
  const revealed=new WeakSet();
  let active=false,deadline,restoreWatch;
  function checkIn(ms){clearTimeout(deadline);deadline=setTimeout(()=>stop('timeout'),ms).unref();}
  const verify=win=>{
    const shown=revealed.has(win),bounds=win.getBounds();
    const okBounds=(interactive && shown && win===authorizedMain)
      ? (!desktop.overlaps(screen.getPrimaryDisplay().bounds,bounds) && screen.getDisplayMatching(bounds)?.id===target().id)
      : desktop.inside(target().workArea,bounds);
    if((!shown && (win.isVisible()||win.isFocused()||win.isFocusable())) || !win.webContents.isAudioMuted() ||
      !okBounds)stop('window');
  };
  function present(win,phase){
    check(interactive && !quitting && !revealed.has(win));
    verify(win);
    win.setMenu(null);
    if(phase==='input'){win.setContentProtection(true);win.setSkipTaskbar(false);}
    revealed.add(win);
    win.setFocusable(true);
    win.showInactive();
    verify(win);
    check(win.isVisible() && win.isFocusable());
    step(phase);
  }
  // CDS is private to this launch; model TLS additionally requires an active interactive session.
  const socket=require('node:net').Socket.prototype;
  const connect=socket.connect;
  socket.connect=function(...args){
    const a=Array.isArray(args[0])?args[0][0]:args[0];
    const opts=typeof a==='object'?a:{port:a,host:args[1]};
    if(!desktop.canConnect(opts,this instanceof TLSSocket,cdsPort,interactive && active && !quitting,daily)){
      // Reject a pending request to a departed local index without exiting Fold.
      if(daily && opts?.host==='127.0.0.1')throw Error('INDEX_DISCONNECTED');
      stop('network');
    }
    return connect.apply(this,args);
  };
  globalShortcut.register=()=>false;
  app.focus=shell.openExternal=Notification.prototype.show=deny;
  function beginQuit(){quitting=true;active=false;restoreWatch?.stop();checkIn(30000);}
  if(interactive){
    if(!daily)app.once('before-quit',beginQuit);
    app.on('session-created',s=>s.on('will-download',event=>event.preventDefault()));
  }
  for(const method of ['showErrorBox','showMessageBox','showMessageBoxSync','showOpenDialog','showSaveDialog'])dialog[method]=deny;
  app.on('web-contents-created',(_,wc)=>{
    wc.setAudioMuted(true);
    wc.on('devtools-opened',deny);
    wc.__vcpOwnWindowOpenHandler=true;
    wc.setWindowOpenHandler(()=>({action:'deny'}));
    wc.on('will-attach-webview',event=>event.preventDefault());
    wc.on('will-navigate',event=>event.preventDefault());
  });
  app.once('ready',()=>{
    screenId=target().id;
    for(const name of ['display-added','display-removed','display-metrics-changed'])screen.on(name,deny);
    const ses=session.defaultSession;
    ses.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_,reply)=>reply({cancel:true}));
    ses.setPermissionRequestHandler((_,__,reply)=>reply(false));
    ses.setPermissionCheckHandler(()=>false);
    step('guard');
  });
  app.on('browser-window-created',(_,win)=>{
    if(++windows>2 || (win.webContents.session===session.defaultSession)!==(windows===2))stop('window');
    const isMainWin=windows===2;
    if(!interactive)win.show=win.focus=win.showInactive=()=>stop('window');
    else {
      if(!isMainWin)win.on('will-move',event=>event.preventDefault());
      else win.on('will-move',(event,rect)=>{
        if(!rect || desktop.overlaps(screen.getPrimaryDisplay().bounds,rect) || screen.getDisplayMatching(rect)?.id!==target().id)event.preventDefault();
      });
      win.on('will-resize',event=>event.preventDefault());
      win.webContents.on('render-process-gone',deny);
      win.webContents.on('before-input-event',(event,input)=>{
        if(input.key==='F11'||input.key==='F12'||input.key==='F5'||(input.control && input.key.toLowerCase()==='r'))event.preventDefault();
      });
    }
    const visible=()=>{if(!revealed.has(win)){win.hide();stop('window');}verify(win);};
    win.on('show',visible);
    win.on('focus',visible);
    win.once('closed',()=>{if(++closed===2)step('closed');});
    win.on('move',()=>verify(win));
    win.on('resize',()=>verify(win));
    verify(win);
  });
  function done(){
    if(!rendered||!service||quitting||active)return;
    check((daily ? provisioned : service.isReady) && windows===2 && closed===1 && BrowserWindow.getAllWindows().length===1);
    const wc=rendered.webContents,prefs=wc.getLastWebPreferences();
    // Electron 44 omits devTools in the returned subset. Enforce it at construction too.
    check(rendered===authorizedMain && !wc.isDevToolsOpened() && !wc.devToolsWebContents &&
      (!Object.hasOwn(prefs,'devTools') || prefs.devTools===false));
    if(interactive){
      clearTimeout(deadline);
      present(rendered,'chat');
      active=true;
      return;
    }
    quitting=true;
    setImmediate(()=>{
      check(service.isReady && windows===2 && BrowserWindow.getAllWindows().length===1);
      verify(rendered);
      app.quit();
    });
  }
  let authorizedMain;
  const sessionGuard=Object.freeze({
    createMain(options){
      check(!authorizedMain && windows===1 && closed===1);
      authorizedMain=desktop.createMain(BrowserWindow,options);
      restoreWatch?.attach(authorizedMain.webContents);
      return authorizedMain;
    },
    interactive,daily:record,
    presentEntry(win){check(windows===1 && !closed);present(win,'input');},
    page(wc,p,origin,model){
      const prefs=wc.getLastWebPreferences();
      check(windows===1 && !wc.session.isPersistent() && prefs.sandbox && !prefs.devTools && prefs.contextIsolation && !prefs.nodeIntegration);
      check(wc.getURL()===pathToFileURL(path.join(__dirname,'helium-entry.html')).href);
      check(origin===fixed.origin && model===fixed.model && ['maxInput','maxOutput','maxRequests'].every(k=>p[k]===fixed[k]));
      step('page');
    },
    sealed(){
      check(windows===1 && BrowserWindow.getAllWindows().length===0);
      if(daily)restoreWatch=require('./restore-watch.cjs').watchRestore(pathToFileURL(path.join(project,'main.html')).href,checkIn);
      else checkIn(35000);
      step('sealed');
    },
    async provision(dir,host,manager){
      check(dir===root);
      if(record)await profiles.restore(record,host,manager);
      else await desktop.provision(dir,host,manager);
      if(daily)check(host.dailyOnly===true);
      provisioned=true;
      step('agent');
    },
    windowOptions(){
      const a=target().workArea;

      const width=Math.min(1860,a.width-96),height=Math.min(1180,a.height-96);
      return {x:a.x+Math.floor((a.width-width)/2),y:a.y+Math.floor((a.height-height)/2),width,height,
        focusable:false,skipTaskbar:!interactive,movable:interactive,resizable:false,maximizable:false,minimizable:false,fullscreenable:false};
    },
    bindService(lifecycle){
      if(daily){
        check(provisioned && lifecycle.indexOnly===true && !service);
        service=lifecycle;
        // A validated port is valid only for this process generation, including its health probe.
        lifecycle.on('validated-port',p=>{cdsPort=p;});
        lifecycle.on('state',state=>{if(state.status==='restarting'||state.status==='blocked')cdsPort=undefined;});
        lifecycle.on('exit',()=>{if(!lifecycle.process)cdsPort=undefined;});
        lifecycle.on('ready',()=>{check(cdsPort===lifecycle.handshake.port);step('cds');});
        done();
        return;
      }
      lifecycle.once('validated-port',p=>{check(Number.isInteger(p)&&p>0&&p<=65535);cdsPort=p;});
      lifecycle.once('ready',()=>{check(cdsPort===lifecycle.handshake.port);service=lifecycle;step('cds');done();});
      lifecycle.on('exit',()=>{cdsPort=undefined;if(!quitting)deny();});
    },
    renderer(event,win){
      check(event.senderFrame===win.webContents.mainFrame && event.senderFrame.url===pathToFileURL(path.join(project,'main.html')).href);
      verify(win);restoreWatch?.stop();rendered=win;step('renderer');done();
    },
    drained(){
      // A vetoed daily close is not a shutdown. Never time out the retry UI.
      if(daily)beginQuit();
      check(quitting);step('drained');
    }
  });
  checkIn(interactive?325000:35000);
  require('./helium-bootstrap.cjs').start(policy,sessionGuard);
}
function failed(error){
  const line=String(error?.stack||'').match(/helium-session\.cjs:(\d+):/);
  step('denied'+(line?.[1]||''));app.exit(78);
}
process.once('uncaughtException',failed);
process.once('unhandledRejection',failed);
