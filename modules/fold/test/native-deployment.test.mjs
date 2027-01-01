import test from 'node:test';
import a from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {deployment as setup,localKey as key} from './fixtures/topic-loop.mjs';
const spec=(name,run)=>test('P0-1 '+name,{timeout:10000},run);


spec('absent and explicitly disabled config do not provision any catalog',async t=>{
  const p=await setup(t);a.equal(await p.open({}),null);await p.configure({version:1,enabled:false});a.equal(await p.open({}),null);
  await a.rejects(fs.stat(join(p.root,'fold-routes')),{code:'ENOENT'});a.equal(p.requests.length,0);
});
for(const [name,patch] of Object.entries({provider:{provider:'./load.mjs'},version:{version:2},enabled:{enabled:'true'},migration:{routing:'all'},secret:{apiKey:key},flag:{sampleTools:true}}))
  spec('reject product configuration '+name,async t=>{const p=await setup(t);await p.configure({...p.config,...patch});await a.rejects(p.open(),/INVALID_FOLD_CONFIG/);});
for(const [name,patch] of Object.entries({port:{port:80},model:{models:['*']},pin:{keySha256:'wrong'},grant:{key},scheme:{url:'https://example.invalid'},protocol:{protocol:{json:'yes'}},epoch:{epoch:0},profile:{profileId:randomUUID()}}))
  spec('reject launcher authority '+name,async t=>{const p=await setup(t);await p.configure();Object.assign(p.grant,patch);await a.rejects(p.open(),/INVALID_LOCAL_GRANT|FOLD_MODEL_DENIED|FOLD_PROFILE_MISMATCH/);a.equal(p.requests.length,0);});
spec('config alone cannot grant; fixture and product cannot mix',async t=>{
  const p=await setup(t);await p.configure();await a.rejects(p.open({VCPCHAT_APP_DATA_DIR:p.root}),/INVALID_LOCAL_GRANT/);
  for(const flag of ['PILOT','MODEL_FIXTURES','HANDOFF','FINISH','SAMPLE_TOOLS'])await a.rejects(p.open({...p.env(),['VCPCHAT_FOLD_'+flag]:'1'}),/FOLD_MODE_MISMATCH/);
  await a.rejects(p.open({...p.env(),VCPCHAT_APP_DATA_DIR:tmpdir()}),/FOLD_MODE_MISMATCH/);
  await p.write('.fold-fixture','foreign');await a.rejects(p.open(),/FOLD_MODE_MISMATCH/);
});
spec('no ambient test flag, no fixture import or fallback during product composition',async t=>{
  const p=await setup(t);const loaded=[];
  const hook=registerHooks({resolve(specifier,ctx,next){
    const found=next(specifier,ctx);
    if (/\/fold\/native\/(?:fixture-[^/]+|model-settings|sample-reader|start)\.mjs$/.test(found.url)) throw Error('TEST_MODULE_LOADED');
    loaded.push(found.url);return found;
  }});
  try {
    await p.create();a((await p.send('direct')).success);a.equal(p.requests.length,1);
    a(loaded.some(url=>url.endsWith('/product.mjs')));
  } finally {hook.deregister();}
});
spec('even a matching pin cannot turn a non-local credential into a local grant',async t=>{
  const p=await setup(t),unapproved='not-a-local-token';
  p.grant.keySha256=createHash('sha256').update(unapproved).digest('hex');
  await p.write('settings.json',{...p.settings,vcpApiKey:unapproved});await p.create();
  a.equal((await p.send('no')).code,'FORBIDDEN');a.equal(p.requests.length,0);
});
spec('config removed while running blocks delivery; missing config on restart blocks takeover',async t=>{
  const p=await setup(t);await p.create();await fs.unlink(join(p.root,'fold-runtime.json'));
  a.equal((await p.send('no')).code,'FORBIDDEN');a.equal(p.requests.length,0);await a.rejects(p.open({}),/FOLD_REQUIRES_ROUTER/);
});
spec('one local endpoint, no fixture flags, same epoch resume, new epoch no replay',async t=>{
  const p=await setup(t);await p.create();a((await p.send('one')).success);await p.open();a((await p.send('two')).success);
  a.equal(p.requests.length,2);a.deepEqual(p.requests[1].body.messages.slice(1).map(x=>x.content),['one','ok','two']);
  p.grant.epoch++;const host=await p.open();a((await p.send('three')).success);a.equal(p.requests.length,3);
  a.deepEqual(p.requests[2].body.messages.slice(1).map(x=>x.content),['three']);a(p.requests.every(x=>x.ok&&x.url==='/v1/chat/completions'&&!x.body.stream&&!x.body.tools?.length));
  a.equal((await host.inspectRows({itemId:'Cedar',topicId:'new'})).length,6);
  const text=await fs.readFile(join(p.root,'fold-routes/routes.json'),'utf8');a(!text.includes(key));a.equal(JSON.parse(text).version,3);
  p.grant.epoch--;await a.rejects(p.open(),/FOLD_POLICY_CONFLICT/);
});
spec('same epoch cannot expand grants even before first chat',async t=>{
  const p=await setup(t);await p.create();p.grant.models.push('second');await a.rejects(p.open(),/FOLD_POLICY_CONFLICT/);
  p.grant.epoch++;await p.open();p.grant.serviceId=randomUUID();p.grant.epoch++;await a.rejects(p.open(),/FOLD_POLICY_CONFLICT/);
});
spec('reject config removal, changed origin, unauthorized credential, role leak and old model before POST',async t=>{
  const p=await setup(t);await p.create();a((await p.send('one')).success);
  const denied=async()=>{a.equal((await p.send('must not leave')).success,false);a.equal(p.requests.length,1);};
  await p.configure({version:1,enabled:false});await denied();await p.configure();
  for(const patch of [{vcpServerUrl:p.settings.vcpServerUrl+'/bad'},{enableVcpToolInjection:true},{vcpApiKey:'local-only-'+'0'.repeat(32)}]){await p.write('settings.json',{...p.settings,...patch});await denied();}
  await p.write('settings.json',p.settings);for(const patch of [{model:'not-approved'},{systemPrompt:key}]){await p.write(p.agentPath,{...p.agent,...patch});await denied();}
});
spec('off or damaged catalog never falls back to original',async t=>{
  const p=await setup(t);await p.create();await p.close();await p.configure({version:1,enabled:false});await a.rejects(p.open({}),/FOLD_REQUIRES_ROUTER/);
  await p.configure();await fs.rename(join(p.root,'fold-routes'),join(p.root,'missing'));await a.rejects(p.open(),/LOST_PRODUCT_CATALOG/);
});
spec('v2 catalog refused and preserved',async t=>{
  const p=await setup(t);await p.create();await p.close();const file='fold-routes/routes.json',obj={version:2,rows:[]};await p.write(file,obj);await a.rejects(p.open(),/INVALID_CATALOG/);a.deepEqual(JSON.parse(await fs.readFile(join(p.root,file))),obj);
});

