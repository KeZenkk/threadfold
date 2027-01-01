'use strict';
// No caller-selected profile or token file. One dedicated desktop namespace.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {fixed,provision} = require('./helium-desktop.cjs');
const fail = () => { throw Error('INVALID_DAILY_PROFILE'); };
function requireState(ok) { if (!ok) fail(); }
function directory(env) {
  const base=env.LOCALAPPDATA;
  requireState(typeof base==='string' && path.isAbsolute(base));
  return path.resolve(base,'VCPChat-Fold-Daily-v1');
}
function exists(file) { return fs.lstatSync(file,{throwIfNoEntry:false}); }
function regular(file) {
  const info=exists(file);
  requireState(info?.isFile() && info.nlink===1);
  return file;
}
function json(file) { return JSON.parse(fs.readFileSync(regular(file),'utf8')); }
function save(file,data) { fs.writeFileSync(file,JSON.stringify(data),{flag:'wx',flush:true,mode:0o600}); }
function validRoot(root,env) {
  requireState(root===directory(env) && exists(root)?.isDirectory() &&
    path.dirname(fs.realpathSync(root))===fs.realpathSync(path.dirname(root)));
}
// Hold a process-scoped file lock even while the credential page is open.
// No persistent transaction data. This is separate from Fold's catalog lease.
function acquire(root,env) {
  validRoot(root,env);
  const file=path.join(root,'daily.guard');
  if(exists(file))regular(file);
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(file);
  try { db.exec('BEGIN EXCLUSIVE'); }
  catch(error) {
    db.close();
    if(error.errcode===5)throw Error('DAILY_BUSY');
    throw error;
  }
  return ()=>db.close();
}
function topicDirectory(root,id,create) {
  let dir=root;
  for(const name of ['UserData',id,'topics','default']) {
    dir=path.join(dir,name);
    if(!exists(dir)) {
      if(!create)return false;
      fs.mkdirSync(dir);
    }
    requireState(exists(dir).isDirectory());
  }
  requireState(!exists(path.join(dir,'history.json')));
  return true;
}
function initialize(env) {
  const root=directory(env);
  if(!exists(root)) {
    const staging=fs.mkdtempSync(root+'.new-');
    const profileId=randomUUID();
    // Failed staging directories never become a usable profile.
    save(path.join(staging,'daily.json'),{version:1,profileId,serviceId:randomUUID(),createdAt:Date.now()});
    save(path.join(staging,'fold-runtime.json'),{version:1,enabled:true,profileId,provider:'helium-daily',routing:'new'});
    save(path.join(staging,'settings.json'),{uiMode:'next',enableDistributedServer:false,enableVcpToolInjection:false,assistantEnabled:false});
    fs.renameSync(staging,root);
  }
  inspect(root,env);
  return root;
}
function inspect(root,env) {
  validRoot(root,env);
  const file=(...parts)=>path.join(root,...parts);
  const meta=json(file('daily.json'));
  const {profileId,serviceId,createdAt}=meta;
  requireState(meta.version===1 && Object.keys(meta).length===4 && Number.isSafeInteger(createdAt) && createdAt>0 &&
    [profileId,serviceId].every(id=>typeof id==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) && profileId!==serviceId);
  const id='_Agent_Helium_'+createdAt;
  const config=json(file('fold-runtime.json')),settings=json(file('settings.json'));
  requireState(config.version===1 && config.enabled===true && config.provider==='helium-daily' && config.routing==='new' && config.profileId===profileId &&
    settings && typeof settings==='object' && !Array.isArray(settings) && !settings.vcpServerUrl && !settings.vcpApiKey && !settings.enableDistributedServer && !settings.enableVcpToolInjection && !settings.assistantEnabled);
  const ready=!!exists(file('daily.ready'));
  requireState(topicDirectory(root,id,false) || !ready);
  if(ready)requireState(json(file('daily.ready'))===profileId);
  const marked=!!exists(file('fold-profile'));
  if(marked)requireState(fs.readFileSync(regular(file('fold-profile')),'utf8')===profileId);
  const catalog=file('fold-routes','routes.json');
  let previous;
  for(const name of ['Agents','UserData','fold-routes'])if(exists(file(name)))requireState(exists(file(name)).isDirectory());
  const agent=file('Agents',id),cfg=path.join(agent,'config.json');
  if(exists(agent))requireState(exists(agent).isDirectory());
  if(exists(catalog)) {
    const {pin,rows,version}=json(catalog);
    requireState(version===3 && pin?.daily===true && pin.helium===true && pin.experience===true && pin.profileId===profileId && pin.serviceId===serviceId &&
      Number.isSafeInteger(pin.epoch) && pin.epoch>=1 && /^[a-f0-9]{64}$/.test(pin.stamp) && Array.isArray(rows) && rows.every(r=>['creating','pilot'].includes(r.kind)));
    previous=Object.freeze({...pin});
    const row=rows.find(r=>r.topic?.ownerType==='agent' && r.topic.ownerId===id && r.topic.topicId==='default');
    if(ready)requireState(marked && row?.kind==='pilot');
    if(row?.kind==='pilot' || exists(cfg)) {
      const data=json(cfg);
      requireState(row && data.model===fixed.model && data.topics.filter(t=>t.id==='default' && t.createdAt===createdAt).length===1);
    }
  } else {
    requireState(!ready && !marked && !exists(cfg) && !exists(file('fold-routes','catalog.created')));
    // The native main process prepares the empty attachment store before Fold.
    for(const name of ['Agents','UserData']) {
      if(!exists(file(name)))continue;
      for(const item of fs.readdirSync(file(name),{withFileTypes:true})) {
        requireState(name==='UserData' && item.name==='attachments' && item.isDirectory() &&
          !item.isSymbolicLink() && fs.readdirSync(file(name,item.name)).length===0);
      }
    }
  }
  const policy=Object.freeze({profileId,serviceId,epoch:previous?.epoch??1,maxInput:fixed.maxInput,maxOutput:fixed.maxOutput,maxRequests:fixed.maxRequests});
  return Object.freeze({root,id,createdAt,policy,previous,ready});
}
async function restore(record,host,manager) {
  const {root,id,createdAt,policy,ready}=record;
  requireState(host.productMode && host.experienceModels?.length===1 && host.experienceModels[0]===fixed.model);
  if(!host.pilotTopics().length) {
    requireState(!ready);
    await provision(root,host,manager,createdAt);
  }
  requireState(host.classify({ownerType:'agent',ownerId:id,topicId:'default'})==='pilot');
  // Reservation recovery may have finished after the agent config was committed.
  requireState(topicDirectory(root,id,!ready));
  if(!ready)save(path.join(root,'daily.ready'),policy.profileId);
  return id;
}
module.exports=Object.freeze({initialize,inspect,directory,restore,acquire});
