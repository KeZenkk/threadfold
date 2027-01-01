import test from 'node:test';
import a from 'node:assert/strict';
import fs from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import desktop from '../native/helium-desktop.cjs';
import {HELIUM_LIMITS} from '../runtime/request-adapter.mjs';
import {HELIUM_MODEL,HELIUM_ORIGIN,sealHeliumGrant,consumeHeliumGrant} from '../native/helium-provider.mjs';
import {sandbox,grant,fakeStorage,topic,endpoint} from './fixtures/helium.mjs';
import {frame,done} from './fixtures/topic-loop.mjs';
const {plan,prepare,secondary,fixed,provision}=desktop;
const tmp=t=>{
  const path=fs.mkdtempSync(join(resolve(tmpdir()),'vcpchat-e2-'));
  t.after(()=>fs.rmSync(path,{recursive:true,maxRetries:4}));return path;
};
const monitor={id:3,scaleFactor:1,size:{width:2560,height:1440},workArea:{width:2560,height:1400}};
const primary={...monitor,id:1,scaleFactor:1.5};
test('desktop: only one physical secondary at 100%',()=>{
  a.equal(secondary([primary,monitor],1),monitor);
  for(const list of [[primary],[{...monitor,id:1}],[primary,monitor,{...monitor,id:4}],[{...monitor,scaleFactor:1.5}],[{...monitor,size:{width:3840,height:2160}}],[{...monitor,workArea:{width:900,height:600}}]])a.throws(()=>secondary(list,1));
});
test('desktop: grant, debug and environment data are not forwarded',t=>{
  const root=tmp(t),env={SystemRoot:'Windows',NODE_OPTIONS:'synthetic',HTTP_PROXY:'synthetic',VCPCHAT_FOLD_EXPERIENCE_GRANT:'synthetic',VCPCHAT_APP_DATA_DIR:'synthetic',VCPCHAT_E2E_TEST:'1',ELECTRON_RUN_AS_NODE:'1',NEWAPI_KEY:'synthetic'};
  const p=plan(root,env,[]);
  a.deepEqual(p.options.env,{SystemRoot:'Windows',VCPCHAT_APP_DATA_DIR:root});a.equal(p.options.shell,false);
  a(!/synthetic|remote-debugging|--inspect|puppeteer|quiet\.cjs/i.test(JSON.stringify(p)));
  for(const arg of ['--live','--token=synthetic','--remote-debugging-port=0','--show'])a.throws(()=>plan(root,{},[arg]));
  a.throws(()=>plan(tmpdir(),{},[]));a.throws(()=>plan(join(root,'profile'),{},[]));
});
test('desktop: fresh credentials-free policy cannot overwrite a profile',t=>{
  const root=tmp(t),p=prepare(root),q=prepare(tmp(t));
  a.notEqual(p.profileId,q.profileId);a.notEqual(p.serviceId,q.serviceId);a(Object.isFrozen(p));
  a.deepEqual(fixed,{origin:HELIUM_ORIGIN,model:HELIUM_MODEL,...HELIUM_LIMITS});
  a.equal(fixed.origin+'/v1/chat/completions','https://gateway.example.invalid/v1/chat/completions');a.equal(fixed.model,'aistudio/gemini-helium');
  a.deepEqual([p.maxInput,p.maxOutput,p.maxRequests],[32768,8192,12]);
  const file=join(root,'fold-runtime.json'),saved=fs.readFileSync(file,'utf8');
  a.throws(()=>prepare(root));a.equal(saved,fs.readFileSync(file,'utf8'));a.equal(JSON.parse(saved).profileId,p.profileId);
  a(!/apiKey|ServerUrl|token|https:/i.test(fs.readFileSync(join(root,'settings.json'),'utf8')));
});
test('desktop: even correct endpoint cannot decrypt preflight grant; ordinary synthetic control works',()=>{
  for(const offline of [true,false]){
    const p=grant(),s=fakeStorage(),input=Buffer.from('synthetic-'+randomUUID());
    const ticket=sealHeliumGrant(p,input,s,offline),provider=consumeHeliumGrant(ticket);
    const cap=provider.issue(topic,{agentId:'x',topicId:'y'},p.serviceId,p.epoch);
    a(input.every(x=>x===0));
    if(offline){a.throws(()=>cap.claimRequest(endpoint));a.throws(()=>cap.select({model:fixed.model}));a.equal(s.opens,0);}
    else {a(cap.claimRequest(endpoint).startsWith('Bearer '));a.equal(s.opens,1);}
    provider.dispose();a.throws(()=>cap.claimRequest(endpoint));
  }
});
test('desktop: new assistant really routes through Fold and inherits 32K/8K without a lower default',async t=>{
  const p=await sandbox(t,()=>new Response(frame('ok','stop')+done,{headers:{'content-type':'text/event-stream'}}));
  Object.assign(p.policy,HELIUM_LIMITS);
  const host=await p.open(),mgr={writeAgentConfig:(id,data)=>p.write('Agents/'+id+'/config.json',data)};
  const id=await provision(p.root,host,mgr);
  await a.rejects(provision(p.root,host,mgr));
  const dest={ownerType:'agent',ownerId:id,topicId:'default'};
  a.equal(host.classify(dest),'pilot');
  const text='雨'.repeat(8100)+'结束';
  a((await p.send(text,dest)).success);a.equal(p.wire.length,1);
  const body=p.wire[0].body;a.equal(body.max_tokens,8192);a.equal(body.model,fixed.model);a.equal(body.messages.at(-1).content,text);
  a.equal(body.tools.length,3);await p.close();await p.verifyDisk();
});

test('interactive: distinct main entry, exact argv, no environment credentials or debugger',t=>{
  const root=tmp(t),env={NEWAPI_KEY:'synthetic',VCPCHAT_FOLD_EXPERIENCE_GRANT:'synthetic',NODE_TLS_REJECT_UNAUTHORIZED:'0',HTTPS_PROXY:'synthetic'};
  const p=desktop.interactivePlan(root,env,[]),offline=plan(root,env,[]);
  a(p.args[0].endsWith('helium-interactive.cjs'));a(offline.args[0].endsWith('helium-preflight.cjs'));
  a.deepEqual(p.args.slice(1),offline.args.slice(1));a.deepEqual(p.options.env,{VCPCHAT_APP_DATA_DIR:root});
  for(const arg of ['--live','--show','--token=synthetic','--remote-debugging-port=0'])a.throws(()=>desktop.interactivePlan(root,{},[arg]));
});
test('interactive: gateway requires active session, strict TLS, exact SNI, port and host',()=>{
  const host='gateway.example.invalid',connect={host,servername:host,port:443,rejectUnauthorized:true};
  const can=desktop.canConnect;
  a(can(connect,true,47123,true));a(!can(connect,false,47123,true));a(!can(connect,true,47123,false));a(!can(connect,true,undefined,true));
  for(const change of [{host:host+'.invalid'},{servername:'other.invalid'},{port:80},{path:'unix'},{rejectUnauthorized:false},{rejectUnauthorized:undefined}])a(!can({...connect,...change},true,47123,true));
  const local={host:'127.0.0.1',port:47123};a(can(local,false,47123,false));a(!can(local,false,47124,true));a(!can({...local,host:'localhost'},false,47123,true));
});
test('interactive: no cross-monitor spill, including negative coordinates',()=>{
  const area={x:-2560,y:-200,width:2560,height:1400},win={x:-2460,y:-100,width:520,height:430};
  a(desktop.inside(area,win));a(desktop.inside(area,area));
  for(const change of [{x:-2561},{y:-201},{x:-519},{y:771},{width:0}])a(!desktop.inside(area,{...win,...change}));
  const primaryRect={x:0,y:0,width:3840,height:2160};
  a(!desktop.overlaps(primaryRect,{x:-2600,y:-100,width:1860,height:1180}));
  a(!desktop.overlaps(primaryRect,{x:-1860,y:0,width:1860,height:1180}));
  a(desktop.overlaps(primaryRect,{x:-1859,y:0,width:1860,height:1180}));
  a(desktop.overlaps(primaryRect,{x:3839,y:100,width:500,height:400}));
  a(!desktop.overlaps(primaryRect,{x:3840,y:100,width:500,height:400}));
});

test('desktop: main requires explicit inspector denial before native construction',()=>{
  let count=0;
  class Window{constructor(o){count++;this.prefs=o.webPreferences;}}
  const prefs={devTools:false,nodeIntegration:false,contextIsolation:true};
  const make=(p,extra)=>desktop.createMain(Window,{show:false,focusable:false,webPreferences:p,...extra});
  for(const p of [{},{...prefs,devTools:undefined},{...prefs,devTools:true},{...prefs,nodeIntegration:true},{...prefs,contextIsolation:false}])a.throws(()=>make(p));
  a.throws(()=>make(prefs,{show:true}));a.throws(()=>make(prefs,{focusable:true}));a.equal(count,0);
  a.equal(make(prefs).prefs.devTools,false);a.equal(count,1);
});
