import test from 'node:test';
import a from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {Socket} from 'node:net';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import daily from '../native/daily-profile.cjs';
import desktop from '../native/helium-desktop.cjs';
import {sealDailyGrant,sealHeliumGrant} from '../native/helium-provider.mjs';
import {openConfiguredFold} from '../native/deployment.mjs';
import {fakeStorage,endpoint,model} from './fixtures/helium.mjs';
import {done,frame,toolCall,toolReply} from './fixtures/topic-loop.mjs';

async function setup(t) {
  const home=await fs.mkdtemp(path.join(tmpdir(),'fold-daily-test-'));
  const env={LOCALAPPDATA:home},root=daily.initialize(env),record=()=>daily.inspect(root,env);
  const {id}=record(),topic={ownerType:'agent',ownerId:id,topicId:'default'};
  const file=(...parts)=>path.join(root,...parts),cfg=file('Agents',id,'config.json');
  env.VCPCHAT_APP_DATA_DIR=root;
  const wc={mainFrame:{url:pathToFileURL(file('main.html')).href},getURL:()=>wc.mainFrame.url,isDestroyed:()=>false};
  const ctx={root,app:{getAppPath:()=>root},getWindow:()=>({webContents:wc})};
  const manager={writeAgentConfig:(key,data)=>{a.equal(key,id);return fs.writeFile(cfg,JSON.stringify(data),{flag:'wx'});}};
  const A='synthetic-A-'+randomUUID(),B='synthetic-B-'+randomUUID(),storage=fakeStorage(),posts=[];
  let host,token,ticket;
  t.mock.method(Socket.prototype,'connect',()=>a.fail('must not open network'));
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    a.equal(String(url),endpoint);a(init.headers.authorization==='Bearer '+token);a(!init.body.includes(token));
    const body=JSON.parse(init.body),last=body.messages.at(-1);
    a.equal(body.model,model);a.equal(body.max_tokens,8192);posts.push(body.messages);
    const output=last.content==='unit-tool'?toolReply(toolCall(0,'test','calculator',{op:'multiply',a:17,b:23})):frame('answer-'+posts.length,'stop');
    return new Response(output+done,{headers:{'content-type':'text/event-stream'}});
  });
  const open=grant=>openConfiguredFold({...ctx,heliumGrant:grant},env);
  const close=async()=>{if(host)a(await host.drain());host=undefined;};
  const start=async(key=A,create=true)=>{
    await close();token=key;const doc=record(),bytes=Buffer.from(key);
    ticket=sealDailyGrant(doc,bytes,storage);a(bytes.every(b=>b===0));host=await open(ticket);
    if(create)a.equal(await daily.restore(doc,host,manager),id);
    return host;
  };
  async function send(content){
    const result=await host.route({sender:wc,senderFrame:wc.mainFrame},'submit',{topic,trigger:'reply',message:{role:'user',content,name:'Test',timestamp:Date.now(),id:'msg_'+randomUUID(),attachments:[]}},()=>a.fail('fallback'));
    a(result.success);await t.waitFor(()=>a(!host.active),{timeout:6000,interval:10});
  }
  t.after(async()=>{await close();ticket?.revoke();await fs.rm(home,{recursive:true,maxRetries:5});});
  await fs.mkdir(file('Agents'));
  return {A,B,env,root,record,topic,cfg,file,posts,open,start,send,close,storage,manager,event:{sender:wc,senderFrame:wc.mainFrame},get ticket(){return ticket;}};
}

test('daily: one protected namespace, no credentials or alternate profile in launch arguments',async t=>{
  const p=await setup(t),doc=p.record();a.equal(daily.initialize(p.env),p.root);a.deepEqual(p.record(),doc);
  const plan=desktop.dailyPlan(p.root,{...p.env,NEWAPI_KEY:p.A,NODE_OPTIONS:'--inspect'},[]);
  a(plan.args[0].endsWith('daily-entry.cjs'));a(!JSON.stringify(plan).includes(p.A));a(!plan.options.env.NODE_OPTIONS);
  a.throws(()=>desktop.plan(p.root,p.env,[]));a.throws(()=>desktop.dailyPlan(p.root,p.env,['--live']));
  a.throws(()=>daily.inspect(p.root,{LOCALAPPDATA:p.root}));
  await a.rejects(p.open(undefined),/FOLD_MODE_MISMATCH/);
  await a.rejects(p.open(sealHeliumGrant(doc.policy,Buffer.from(p.A),p.storage)),/FOLD_MODE_MISMATCH/);
  await fs.unlink(p.file('daily.json'));a.throws(()=>daily.initialize(p.env));
});
test('daily: same token new one-shot ticket resumes authorized pairs, one ledger and one tool result',async t=>{
  const p=await setup(t);await p.start();await p.send('unit-tool');a.equal(p.posts.length,2);
  a.equal(JSON.parse(p.posts[1].at(-1).content).result,391);const id=p.record().id;
  const cfg=JSON.parse(await fs.readFile(p.cfg));cfg.temperature=0.3;await fs.writeFile(p.cfg,JSON.stringify(cfg));
  await p.close();await a.rejects(p.open(p.ticket),/INVALID_HELIUM_GRANT/);
  const h=await p.start();a.equal(p.record().id,id);a.equal(p.posts.length,2);a.equal(h.pilotTopics().length,1);
  a.equal(JSON.parse(await fs.readFile(p.cfg)).temperature,0.3);await p.send('follow');
  a.deepEqual(p.posts[2].slice(1).map(m=>m.content),['unit-tool','answer-2','follow']);await p.close();
  const names=await fs.readdir(p.root,{recursive:true});a.equal(names.filter(n=>n.endsWith('history.json')).length,1);
  for(const n of names)if((await fs.lstat(p.file(n))).isFile())a(!(await fs.readFile(p.file(n))).includes(p.A));
});
test('daily: A → B → A never revives prior rounds; new identity can read local history only',async t=>{
  const p=await setup(t);await p.start();await p.send('alpha');const old=p.record();
  const h=await p.start(p.B);a.equal(p.record().policy.epoch,2);a.equal((await h.readRows({itemType:'agent',itemId:old.id,topicId:'default'})).length,2);
  await p.send('beta');await p.close();await a.rejects(p.open(sealDailyGrant(old,Buffer.from(p.A),p.storage)),/FOLD_POLICY_CONFLICT/);
  await p.start(p.A);a.equal(p.record().policy.epoch,3);await p.send('gamma');
  a.deepEqual(p.posts.map(ms=>ms.slice(1).map(m=>m.content)),[['alpha'],['beta'],['gamma']]);
});
test('daily: recover interrupted reservation before native config, no submission on reopening',async t=>{
  const p=await setup(t);const h=await p.start(p.A,false),r=p.record();
  await fs.mkdir(p.file('Agents',r.id));await h.reserveCreation(r.id,'default',r.createdAt);await p.close();
  const restored=await p.start();a.equal(restored.classify(p.topic),'pilot');a(p.record().ready);a.equal(p.posts.length,0);
});
for(const name of ['fold-profile','fold-runtime.json','fold-routes/routes.json','config','settings.json'])test('daily rejects missing '+name+' without overwriting a saved profile',async t=>{
  const p=await setup(t);await p.start();await p.send('stable');await p.close();
  const f=name==='config'?p.cfg:p.file(name);await fs.unlink(f);a.throws(()=>daily.initialize(p.env));
  await a.rejects(fs.stat(f),{code:'ENOENT'});a.equal(p.posts.length,1);
});

test('daily: a second desktop cannot reach authorization until the first leaves',async t=>{
  const p=await setup(t);const unlock=daily.acquire(p.root,p.env);
  try{a.throws(()=>daily.acquire(p.root,p.env),/DAILY_BUSY/);}finally{unlock();}
  daily.acquire(p.root,p.env)();
});
test('daily: unexpected pre-existing legacy history is rejected before authorization',async t=>{
  const p=await setup(t);await p.start();await p.close();
  const file=p.file('UserData',p.record().id,'topics','default','history.json');
  await fs.writeFile(file,'[]',{flag:'wx'});a.throws(()=>p.record());a.equal(await fs.readFile(file,'utf8'),'[]');
});
test('daily: incomplete or foreign global settings cannot activate a provider',async t=>{
  const p=await setup(t);for(const data of [[],{vcpServerUrl:'https://invalid.invalid'},{vcpApiKey:'synthetic'},{enableDistributedServer:true}]){
    await fs.writeFile(p.file('settings.json'),JSON.stringify(data));a.throws(()=>p.record());
  }
});
test('daily: config saved after reservation, before enrollment, resumes without a second assistant',async t=>{
  const p=await setup(t);const h=await p.start(p.A,false),r=p.record();
  await fs.mkdir(p.file('Agents',r.id));await h.reserveCreation(r.id,'default',r.createdAt);
  await p.manager.writeAgentConfig(r.id,{name:'keep',model,topics:[{id:'default',createdAt:r.createdAt}]});
  const opened=await p.start();a.deepEqual(opened.pilotTopics(),[p.topic]);a.equal(JSON.parse(await fs.readFile(p.cfg)).name,'keep');a.equal(p.posts.length,0);
});
test('daily: model, service and profile mismatches cannot silently regenerate identities',async t=>{
  const p=await setup(t);await p.start();await p.close();const meta=p.file('daily.json'),original=JSON.parse(await fs.readFile(meta));
  for(const k of ['serviceId','profileId','createdAt']){
    await fs.writeFile(meta,JSON.stringify({...original,[k]:k==='createdAt'?original.createdAt+1:randomUUID()}));a.throws(()=>p.record());
  }
  await fs.writeFile(meta,JSON.stringify(original));await fs.writeFile(p.cfg,JSON.stringify({...JSON.parse(await fs.readFile(p.cfg)),model:'other'}));a.throws(()=>p.record());
});

test('daily: allow native empty attachment dir only, never adopt foreign contents',async t=>{
  const p=await setup(t),dir=p.file('UserData','attachments');await fs.mkdir(dir,{recursive:true});
  a(!p.record().ready);await fs.writeFile(path.join(dir,'foreign'),'test');a.throws(()=>p.record());
  await fs.unlink(path.join(dir,'foreign'));await fs.mkdir(p.file('Agents','other'));a.throws(()=>p.record());
});

test('daily: drain during the final write must retain a usable retry cursor, not close the subscription',async t=>{
  const p=await setup(t),h=await p.start(),{event,topic}=p;
  const cursor=(await h.view(event,undefined,undefined,topic)).pilot;
  const write=fs.writeFile,hold=Promise.withResolvers();let attempts=0;
  const hook=t.mock.method(fs,'writeFile',async(file,data,...args)=>{
    if(String(file).startsWith(p.file('fold-routes')+path.sep) && String(file).endsWith('.tmp') && typeof data==='string' && data.includes('answer-1')){
      attempts++;
      if(attempts<=2){await hold.promise;throw Object.assign(Error('fixture'),{code:'ENOSPC'});}
    }
    return write(file,data,...args);
  });
  syncBuiltinESMExports();
  let result,drained;
  try {
    const message={id:'msg_'+randomUUID(),role:'user',name:'Test',timestamp:Date.now(),content:'guard',attachments:[]};
    a((await h.route(event,'submit',{topic,trigger:'reply',message})).success);
    await t.waitFor(()=>a.equal(attempts,1),{timeout:5000});
    const drain=h.drain();a(h.draining);
    const frame=h.view(event,cursor,0,topic);hold.resolve();
    drained=await drain;result=await frame;
    a.equal(drained,false);a(!h.draining);
    a.equal(result.frame?.storage,'ENOSPC');a(result.frame.saveRunId);
    const retry=()=>h.route(event,'fold-retry-save',{topic,cursor,runId:result.frame.saveRunId});
    a.equal((await retry()).success,false);a.equal(await h.drain(),false);
    a((await retry()).success);a.equal(attempts,3);
    a.equal((await retry()).success,false);a.equal(attempts,3);
  } finally {hold.resolve();hook.mock.restore();syncBuiltinESMExports();}
  a.equal(p.posts.length,1);
  await p.send('after-save');a.deepEqual(p.posts[1].slice(1).map(m=>m.content),['guard','answer-1','after-save']);
});
