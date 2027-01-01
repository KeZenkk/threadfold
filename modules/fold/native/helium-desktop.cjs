'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const project = path.resolve(__dirname,'../../..');
const child = path.join(__dirname,'helium-preflight.cjs');
const executable = path.join(project,'node_modules/electron/dist/electron.exe');
const fixed = Object.freeze({origin:'https://gateway.example.invalid',model:'aistudio/gemini-helium',
  maxRequests:12,maxInput:32768,maxOutput:8192});
const flags = ['--mute-audio','--disable-background-networking','--noerrdialogs','--no-error-dialogs','--allow-multiple-instances'];
function check(ok){if(!ok)throw Error('INVALID_HELIUM_DESKTOP');}
function plan(root,env,extras){
  check(extras.length===0 && path.dirname(root)===path.resolve(os.tmpdir()) && /^vcpchat-e2-[A-Za-z0-9]{6}$/.test(path.basename(root)));
  check(fs.lstatSync(root).isDirectory() && path.dirname(fs.realpathSync(root))===fs.realpathSync(os.tmpdir()));
  return childPlan(root,env,child);
}
function dailyPlan(root,env,extras){
  check(extras.length===0);
  require('./daily-profile.cjs').inspect(root,env);
  return childPlan(root,env,path.join(__dirname,'daily-entry.cjs'));
}
function childPlan(root,env,entry){
  const clean={VCPCHAT_APP_DATA_DIR:root};
  for(const key of ['SystemRoot','WINDIR','SystemDrive','USERPROFILE','APPDATA','LOCALAPPDATA','TMP','TEMP','ComSpec']){
    if(env[key])clean[key]=env[key];
  }
  return {file:executable,args:[entry,...flags,'--user-data-dir='+root],options:{cwd:project,env:clean,windowsHide:true,shell:false}};
}
function prepare(root){
  const policy=Object.freeze({profileId:randomUUID(),serviceId:randomUUID(),epoch:1,
    maxRequests:fixed.maxRequests,maxInput:fixed.maxInput,maxOutput:fixed.maxOutput});
  const write=(name,data)=>fs.writeFileSync(path.join(root,name),JSON.stringify(data),{flag:'wx',mode:0o600});
  write('fold-runtime.json',{profileId:policy.profileId,version:1,enabled:true,provider:'helium',routing:'new'});
  write('settings.json',{uiMode:'next',enableDistributedServer:false,enableVcpToolInjection:false,assistantEnabled:false});
  return policy;
}
function secondary(displays,primary){
  const matches=displays.filter(d=>d.id!==primary && d.id!==-1 && d.scaleFactor===1 && d.size.width===2560 && d.size.height===1440);
  check(matches.length===1 && matches[0].workArea.width>=1500 && matches[0].workArea.height>=960);
  return matches[0];
}
async function provision(root,host,manager,dailyAt){
  const id='_Agent_Helium_'+(dailyAt??Date.now()),topic={id:'default',name:'主要对话',createdAt:dailyAt??Date.now()};
  check(host.productMode && host.experienceModels?.length===1 && host.experienceModels[0]===fixed.model && !host.pilotTopics().length);
  await fs.promises.mkdir(path.join(root,'Agents',id),{recursive:dailyAt!==undefined});
  await host.reserveCreation(id,topic.id,topic.createdAt);
  const prompt='你是 Helium，一位中文对话助手。自然简洁地回答，需要计算、当前时间或示例查询时请使用可用工具，并依据返回结果作答。';
  await manager.writeAgentConfig(id,{name:'Helium',model:fixed.model,systemPrompt:prompt,originalSystemPrompt:prompt,
    promptMode:'original',temperature:0.4,streamOutput:true,stripRegexes:[],topics:[topic],disableCustomColors:true,useThemeColorsInChat:true});
  await fs.promises.mkdir(path.join(root,'UserData',id,'topics',topic.id),{recursive:true});
  await host.enroll(id,topic.id);
  const rows=host.pilotTopics();
  check(rows.length===1 && rows[0].ownerId===id && rows[0].topicId===topic.id && rows[0].ownerType==='agent');
  return id;
}
// Separate launch target; no switch, argv, environment or renderer mode selection.
function interactivePlan(root,env,extras){
  const p=plan(root,env,extras);
  p.args[0]=path.join(__dirname,'helium-interactive.cjs');
  return p;
}
function inside(area,b){
  return b.width>0 && b.height>0 && b.x>=area.x && b.y>=area.y &&
    b.x+b.width<=area.x+area.width && b.y+b.height<=area.y+area.height;
}
function overlaps(a,b){
  return b.width>0 && b.height>0 && b.x<a.x+a.width && b.x+b.width>a.x &&
    b.y<a.y+a.height && b.y+b.height>a.y;
}
const gateway=new URL(fixed.origin).hostname;
function canConnect(options,tlsSocket,port,live,daily=false){
  if(!options || options.path || options.socket)return false;
  const validPort=Number.isInteger(port) && port>0 && port<=65535;
  if(options.host==='127.0.0.1')return validPort && Number(options.port)===port;
  if(!validPort && daily!==true)return false;
  return live===true && tlsSocket===true && options.host===gateway && options.servername===gateway &&
    Number(options.port)===443 && options.rejectUnauthorized===true;
}
function createMain(BrowserWindow,options){
  const prefs=options.webPreferences;
  check(options.show===false && options.focusable===false && prefs?.devTools===false &&
    prefs.contextIsolation===true && prefs.nodeIntegration===false);
  return new BrowserWindow(options);
}
module.exports=Object.freeze({project,plan,prepare,secondary,provision,fixed,check,interactivePlan,dailyPlan,inside,overlaps,canConnect,createMain});
