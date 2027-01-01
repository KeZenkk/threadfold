'use strict';
const {app,BrowserWindow,screen,dialog,safeStorage}=require('electron');
const fs=require('node:fs'),path=require('node:path'),a=require('node:assert/strict');
const {tmpdir}=require('node:os'),{randomUUID}=require('node:crypto'),{pathToFileURL}=require('node:url');
const root=process.env.VCPCHAT_APP_DATA_DIR,mode=process.env.E2B1_CASE;
function stop(){app.exit(79);}
process.on('uncaughtException',stop);process.on('unhandledRejection',stop);
dialog.showErrorBox=stop;app.focus=stop;
if(process.platform!=='win32'||!root||path.dirname(root)!==path.resolve(tmpdir())||!/^vcpchat-e2-\w{6}$/.test(path.basename(root)) ||
   !['drain','quit','cancel','close','mismatch','exhaust','foreign','quitPending'].includes(mode)||!fs.lstatSync(root).isDirectory())throw Error('INVALID_TEST');
const phase=s=>fs.writeFileSync(path.join(root,'phase.txt'),s);
phase('bootstrap');app.setPath('userData',root);app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-background-networking');app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND');
app.on('window-all-closed',()=>{});
const guard=()=>{phase('forbidden operation');stop();throw Error('GUARD');};
require('node:net').Socket.prototype.connect=guard;require('node:dns').lookup=guard;
globalThis.fetch=guard;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let windowCount=0,win,plain,cipher,opens=0,posts=0;
app.on('browser-window-created',(_,w)=>{
  const displays=screen.getAllDisplays().filter(d=>d.id!==screen.getPrimaryDisplay().id && d.size.width===2560&&d.size.height===1440&&d.scaleFactor===1);
  if(++windowCount!==1||displays.length!==1||w.isVisible()||w.isFocusable()||screen.getDisplayMatching(w.getBounds()).id!==displays[0].id)guard();
  w.webContents.setAudioMuted(true);w.on('show',guard);w.on('focus',guard);win=w;
});
setTimeout(stop,21000).unref();
const token='E2B1-FAKE-ONLY-9a7c5d-'+randomUUID();
const zero=b=>!!b&&b.length>0&&b.every(x=>x===0);
function observeStorage(){
  a(safeStorage.isEncryptionAvailable());
  const encrypt=safeStorage.encryptString.bind(safeStorage),decrypt=safeStorage.decryptString.bind(safeStorage);
  safeStorage.encryptString=s=>{
    a(!cipher&&s===token);cipher=encrypt(s);a(Buffer.isBuffer(cipher)&&!cipher.includes(token)&&!zero(cipher));
    a(decrypt(cipher)===token);return cipher;
  };
  safeStorage.decryptString=b=>{a(b===cipher&&!zero(b));opens++;return decrypt(b);};
}
async function drive(){
  for(let i=0;i<500&&!win;i++)await sleep(10);
  a(win);const wc=win.webContents;
  wc.ipc.prependOnceListener('helium:submit',(_,bytes)=>{plain=bytes;});
  phase('entry');
  let ready=false;
  for(let i=0;i<300&&!ready;i++){
    await sleep(15);
    if(wc.getURL().endsWith('/helium-entry.html')&&!wc.isLoading())ready=await wc.executeJavaScript(`document.querySelector('input')?.disabled===false`);
  }
  a(ready&&!wc.session.isPersistent()&&wc.isAudioMuted());
  const prefs=wc.getLastWebPreferences();a(prefs.sandbox&&prefs.contextIsolation&&!prefs.nodeIntegration&&!prefs.devTools);
  phase('validate form');
  a(await wc.executeJavaScript(`(()=>{
    const field=document.querySelector('input'),confirm=document.querySelector('#confirm');
    const enter=v=>{field.value=v;field.dispatchEvent(new Event('input'));return !confirm.disabled;};
    return typeof require==='undefined' && field.type==='password' && !enter('short') && !enter('x'.repeat(4097)) &&
      !enter(' '.repeat(22)) && enter(${JSON.stringify(token)}) && document.querySelector('#target').textContent.includes('最多 3 次');
  })()`));
  phase('submit');
  if(mode==='close')return win.destroy();
  if(mode==='foreign'){
    wc.ipc.emit('helium:submit',{sender:wc,senderFrame:{url:wc.getURL()}},Buffer.from(token));return;
  }
  if(mode==='quitPending'){
    app.once('before-quit',event=>event.preventDefault());app.quit();return;
  }
  await wc.executeJavaScript(`setTimeout(()=>document.querySelector('#${mode==='cancel'?'cancel':'confirm'}').click(),30);true`);
}
async function run(){
  phase('os storage');observeStorage();
  phase('imports');
  const {launchHeliumTrial}=await import('../../native/helium-launch.mjs');
  const {model,endpoint,grant,topic,scope}=await import('../fixtures/helium.mjs');
  const {frame,done,toolCall,toolReply}=await import('../fixtures/topic-loop.mjs');
  const p={...grant(),maxRequests:3};
  const write=(file,value)=>fs.writeFileSync(path.join(root,file),JSON.stringify(value),{mode:0o600});
  fs.mkdirSync(path.join(root,'Agents','Maple'),{recursive:true});
  const agent={name:'Maple',model,topics:[],contextTokenLimit:16384,maxOutputTokens:800,temperature:0,streamOutput:true,systemPrompt:'Hello'};
  write('Agents/Maple/config.json',agent);write('settings.json',{});
  write('fold-runtime.json',{version:1,enabled:true,routing:'new',profileId:mode==='mismatch'?randomUUID():p.profileId,provider:'helium'});
  // Only the credential surface is real. The caller of the host is a synthetic main frame.
  const wc={mainFrame:{url:pathToFileURL(path.join(app.getAppPath(),'main.html')).href},getURL:()=>wc.mainFrame.url,isDestroyed:()=>false};
  const context={root,app,getWindow:()=>({webContents:wc})};
  phase('start');
  const pending=launchHeliumTrial(context,p);p.maxRequests=12;
  const result=await Promise.all([pending.then(host=>({host}),e=>({failure:e.message})),drive()]);
  const {host,failure}=result[0];
  phase('window cleanup');a(windowCount===1&&win.isDestroyed()&&BrowserWindow.getAllWindows().length===0&&opens===0&&posts===0);
  await a.rejects(launchHeliumTrial(context,p),/INVALID_HELIUM_LAUNCH/);
  if(['cancel','close','foreign','quitPending'].includes(mode)){
    a(!host&&failure==='INVALID_HELIUM_LAUNCH'&&!cipher);
    if(mode==='foreign')a(zero(plain));return;
  }
  phase('buffer consumed');a(zero(plain));
  if(mode==='mismatch'){a(!host&&failure==='FOLD_PROFILE_MISMATCH'&&zero(cipher));return;}
  phase('host ready');a(host&&!zero(cipher));a.deepEqual(host.experienceModels,[model]);
  await host.reserveCreation('Maple','new',2);agent.topics.push({id:'new',createdAt:2});write('Agents/Maple/config.json',agent);await host.enroll('Maple','new');
  const wire=[];
  globalThis.fetch=async(url,init)=>{
    posts++;const body=JSON.parse(init.body);
    a(String(url)===endpoint&&init.headers.authorization==='Bearer '+token&&init.method==='POST'&&init.redirect==='manual'&&body.model===model&&body.max_tokens===512&&!init.body.includes(token));
    wire.push(body);
    const data=posts===1?toolReply(toolCall(0,'c1','calculator',{op:'add',a:1,b:2})):frame(posts===2?'three':'follow','stop');
    return new Response(data+done,{headers:{'content-type':'text/event-stream'}});
  };
  async function send(content){
    const reply=await host.route({sender:wc,senderFrame:wc.mainFrame},'submit',{topic,trigger:'reply',message:{role:'user',name:'Test',timestamp:Date.now(),content,id:'msg_'+randomUUID(),attachments:[]}},guard);
    for(let i=0;i<500&&host.active;i++)await sleep(10);
    a(!host.active);return reply;
  }
  phase('tool');a((await send('one plus two')).success);a.equal(posts,2);a.equal(JSON.parse(wire[1].messages.at(-1).content).result,3);
  a(posts===2&&opens===2&&wire.length===2&&!zero(cipher));
  if(mode==='exhaust'){
    phase('follow');a((await send('repeat')).success);a.equal(wire[2].messages.at(-2).content,'three');a.equal((await host.readRows(scope)).length,4);
    phase('limit');await send('fourth blocked');a(posts===3&&opens===3&&wire.length===3);
    phase('erase at exhaustion');a(zero(cipher));
  }
  phase('revoke');
  if(mode==='quit'){
    app.once('before-quit',()=>{if(zero(cipher))phase('PASS '+mode);else stop();});app.quit();return;
  }
  a(await host.drain());a(zero(cipher));
}
app.whenReady().then(run).then(()=>{if(mode!=='quit'){phase('PASS '+mode);app.exit(0);}},stop);
