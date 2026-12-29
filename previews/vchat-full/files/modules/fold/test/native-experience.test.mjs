import test from 'node:test';
import a from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {listenFixture,toolNames,frame,done,toolReply,toolCall} from './fixtures/topic-loop.mjs';
import {openConfiguredFold} from '../native/deployment.mjs';
import {experienceProvider} from '../native/experience-provider.mjs';
import {experienceReaders} from '../runtime/experience-tools.mjs';
import {validCards} from '../runtime/tool-cards.mjs';

const check=(name,f)=>test('E1 '+name,{timeout:12000},f);
const topic={ownerType:'agent',ownerId:'Cedar',topicId:'new'};
const scope={itemType:'agent',itemId:'Cedar',topicId:'new'};
const calc={op:'multiply',a:1287,b:3647};
const key='e1-only-'+randomUUID().replaceAll('-','');
const names=['calculator','current_time','sample_lookup'];
const grantFor=port=>({port,key,models:['sky','river'],profileId:randomUUID(),serviceId:randomUUID(),epoch:1,maxRequests:16,maxOutput:512});
async function setup(t,plan=[]) {
  const root=await fs.mkdtemp(join(tmpdir(),'vcpchat-e1-'));
  const wire=[];let host;
  const server=createServer(async(req,res)=>{
    const bytes=[];for await(const c of req)bytes.push(c);
    const body=JSON.parse(Buffer.concat(bytes));
    const step=plan[wire.length];wire.push({body,ok:req.headers.authorization==='Bearer '+key && req.method==='POST' && req.url==='/v1/chat/completions'});
    const response=typeof step==='function' ? await step() : step;
    if (step===503){res.writeHead(503,{'retry-after':'0'});res.end();return;}
    const calls=Array.isArray(response)?response.map(([n,args],i)=>toolCall(i,'id_'+wire.length+'_'+i,n,args)):null;
    const text='reply-'+wire.length;
    if (body.stream){res.writeHead(200,{'content-type':'text/event-stream'});res.end((calls?toolReply(...calls):frame(text,'stop'))+done);return;}
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{index:0,message:calls?{role:'assistant',content:null,tool_calls:calls.map(({id,type,function:fn})=>({id,type,function:fn}))}:{role:'assistant',content:text},finish_reason:calls?'tool_calls':'stop'}]}));
  });
  const close=async()=>{if(host)a(await host.drain());host=null;};
  t.after(async()=>{try{await close()}finally{server.closeAllConnections();server.close();await fs.rm(root,{recursive:true,maxRetries:5})}});
  await listenFixture(server);
  const grant=grantFor(server.address().port),config={provider:'experience',enabled:true,routing:'new',version:1,profileId:grant.profileId};
  const agent={name:'Cedar',model:'sky',systemPrompt:'Hi {{AgentName}}',contextTokenLimit:8192,maxOutputTokens:800,top_p:0.7,top_k:4,temperature:0,streamOutput:true,topics:[]};
  const write=(file,data)=>fs.writeFile(join(root,file),JSON.stringify(data));
  const save=async patch=>write('Agents/Cedar/config.json',Object.assign(agent,patch));
  await fs.mkdir(join(root,'Agents','Cedar'),{recursive:true});await save();await write('settings.json',{});await write('fold-runtime.json',config);
  const wc={mainFrame:{url:pathToFileURL(join(root,'main.html')).href},getURL:()=>wc.mainFrame.url,isDestroyed:()=>false};
  const context={root,app:{getAppPath:()=>root},getWindow:()=>({webContents:wc})};
  const open=async(extra={},env={})=>{await close();host=await openConfiguredFold({...context,experienceGrant:JSON.stringify(grant),...extra},{VCPCHAT_APP_DATA_DIR:root,...env});return host};
  const create=async()=>{const h=await open();await h.reserveCreation('Cedar','new',2);agent.topics.push({id:'new',createdAt:2});await save();await h.enroll('Cedar','new');return h};
  const send=async(content,dest=topic)=>{const r=await host.route({sender:wc,senderFrame:wc.mainFrame},'submit',{topic:dest,trigger:'reply',message:{role:'user',name:'Test',timestamp:Date.now(),content,id:'msg_'+randomUUID(),attachments:[]}},()=>a.fail('fallback'));await t.waitFor(()=>a(!host.active),{timeout:5000,interval:10});return r};
  return {root,write,wire,grant,config,open,close,create,save,send};
}
// Failure without a partial answer intentionally has no assistant bubble.
async function failed(p,h) {
  const files=(await fs.readdir(p.root,{recursive:true})).filter(s=>s.endsWith('history.json'));
  a.equal(files.length,1);
  const {turns}=JSON.parse(await fs.readFile(join(p.root,files[0]),'utf8'));
  const turn=turns.at(-1);
  a.equal(turn.status,'failed');a(!turn.cards?.length);a(!turn.assistant);
  a.deepEqual((await h.readRows(scope)).map(r=>r.role),['user']);
}
for (const streamOutput of [true,false]) check('one Pi loop, tools, history and private grant; stream='+streamOutput,async t=>{
  const p=await setup(t,[null,[['calculator',calc],['current_time',{}],['sample_lookup',{key:'reef'}]],null,[['calculator',{a:4693689,op:'divide',b:3}]]]);
  await p.save({streamOutput});const h=await p.create();a.deepEqual(h.experienceModels,['sky','river']);
  for (const text of ['你好','计算，查时间和资料','刚才的数除以三']) a((await p.send(text)).success);
  a.equal(p.wire.length,5);
  for (const {body:b,ok} of p.wire){a(ok);a.equal(b.model,'sky');a.equal(b.messages[0].content,'Hi Cedar');a.equal(b.stream,streamOutput);a.deepEqual(toolNames(b),names);a.equal(b.max_tokens,512);a.equal(b.temperature,0);a.equal(b.top_p,0.7);a.equal(b.top_k,4);a(!Object.hasOwn(b,'requestId'))}
  const results=i=>p.wire[i].body.messages.filter(m=>m.role==='tool');
  a.deepEqual(results(2).map(x=>x.tool_call_id),['id_2_0','id_2_1','id_2_2']);
  const [x,y,z]=results(2).map(x=>JSON.parse(x.content).result);a.equal(x,4693689);a.equal(new Date(y).toISOString(),y);a.equal(z,62);
  a.equal(JSON.parse(results(4)[0].content).result,1564563);a.equal(results(3).length,0);
  const before=await h.readRows(scope);a.equal(before.length,6);a.equal(before[3].assistantSegments[0].tool_calls[0].foldValue,4693689);
  const cold=await p.open();a.deepEqual(await cold.readRows(scope),before);a.equal(p.wire.length,5);
  await p.save({maxOutputTokens:128,temperature:0.4});a((await p.send('第一问？')).success);
  const last=p.wire.at(-1).body;a.equal(last.max_tokens,128);a.equal(last.temperature,0.4);
  a.deepEqual(last.messages.slice(1).map(m=>m.content),[...before.map(m=>m.content),'第一问？']);a(!JSON.stringify(last).includes('tool_calls'));
  await p.save({model:'river'});a((await p.send('new model')).success);a.equal(p.wire.at(-1).body.messages.length,2);
  await p.close();for(const f of await fs.readdir(p.root,{recursive:true})) {const file=join(p.root,f);if((await fs.lstat(file)).isFile())a(!(await fs.readFile(file)).includes(key),f)}
});
for(const [name,change] of Object.entries({key:{key:'unapproved'},url:{origin:'https://example.invalid'},tools:{tools:['exec']},badPort:{port:80},badLimit:{maxRequests:0},model:{models:['*']},duplicate:{models:['a','a']},output:{maxOutput:4097},interrupt:{interrupt:true}}))check('reject '+name,()=>a.throws(()=>experienceProvider(JSON.stringify({...grantFor(48888),...change})),/INVALID_EXPERIENCE_GRANT/));
check('no global settings as authority; no background delivery',async t=>{
  const p=await setup(t);await a.rejects(p.open({experienceGrant:undefined}));await a.rejects(p.open({localGrant:'{}'}));await a.rejects(p.open({},{VCPCHAT_FOLD_PILOT:'1'}));
  const h=await p.create();a.equal((await h.deliver({topic})).success,false);a.equal(await h.registerFile('Cedar','new',{}),false);
  for(const settings of [{vcpApiKey:'synthetic'},{vcpServerUrl:'http://127.0.0.1:'+p.grant.port},{enableVcpToolInjection:true}]){await p.write('settings.json',settings);a.equal((await p.send('blocked')).success,false)}
  await p.write('settings.json',{});await p.save({model:'unlisted'});a.equal((await p.send('no')).success,false);a.equal(p.wire.length,0);
});
check('budget counts 503 retry as a second request',async t=>{
  const p=await setup(t,[503]);p.grant.maxRequests=1;const h=await p.create();await p.send('once');a.equal(p.wire.length,1);await failed(p,h);
});
check('one physical budget across follow-up, attempts and ordinary sends',async t=>{
  const p=await setup(t,[[['calculator',calc]]]);p.grant.maxRequests=2;await p.create();await p.send('first');await p.send('second');a.equal(p.wire.length,2);a.equal(p.wire[1].body.messages.at(-1).role,'tool');
});
check('settings revoked during first request deny tool and next POST',async t=>{
  const plan=[];const p=await setup(t,plan);const h=await p.create();plan.push(async()=>{await p.write('fold-runtime.json',{...p.config,provider:'local'});return [['calculator',calc]]});
  await p.send('first');a.equal((await p.send('next')).success,false);a.equal(p.wire.length,1);
  const rows=await h.readRows(scope);a(!rows.some(row=>row.content==='reply-2'));
  a(!rows.flatMap(row=>row.assistantSegments??[]).flatMap(s=>s.tool_calls??[]).some(c=>c.foldStatus==='ok'));
});
for(const [name,args] of [['vability',{action:'list'}],['calculator',{...calc,a:'1287'}],['current_time',{zone:'extra'}],['sample_lookup',{key:'../file'}]])check('deny malformed mixed batch '+name,async t=>{
  const p=await setup(t,[[['calculator',calc],[name,args]]]);const h=await p.create();await p.send('bad');a.equal(p.wire.length,1);await failed(p,h);
});
check('bounded scalar tools and card integrity',()=>{
  const [math,clock,lookup]=experienceReaders();const value=(op,a,b)=>JSON.parse(math.read({op,a,b})).result;
  a.equal(value('add',0.5,1),1.5);a.equal(value('subtract',0,2),-2);a.equal(value('divide',1,0),'DIVISION_BY_ZERO');a.equal(value('multiply',1e9,1e9),'OUT_OF_RANGE');
  a.throws(()=>math.read({...calc,op:'eval'}));a.throws(()=>math.read({...calc,a:NaN}));a.throws(()=>clock.read({code:'no'}));a.throws(()=>lookup.read({key:'__proto__'}));
  const card={name:'calculator',key:JSON.stringify(calc),id:'calc',state:'ok',value:4693689};a(validCards([card]));a(!validCards([{...card,value:1}]));a(!validCards([{...card,key:'bad'}]));
});

check('two topics cannot spend the same last grant',async t=>{
  const p=await setup(t);p.grant.maxRequests=1;const h=await p.create();
  const other={...topic,topicId:'other'};await h.reserveCreation('Cedar','other',3);
  await p.save({topics:[{id:'new',createdAt:2},{id:'other',createdAt:3}]});await h.enroll('Cedar','other');
  await Promise.all([p.send('one'),p.send('two',other)]);
  a.equal(p.wire.length,1);a(p.wire[0].ok);a(['one','two'].includes(p.wire[0].body.messages.at(-1).content));
  a.equal((await p.send('over')).success,false);a.equal(p.wire.length,1);
});
check('mode cannot be downgraded by changing the issuer, even in a new epoch',async t=>{
  const p=await setup(t);await p.create();await p.send('one');await p.close();
  await p.write('fold-runtime.json',{...p.config,provider:'local'});
  const {profileId,serviceId,port,models}=p.grant;
  const raw=JSON.stringify({profileId,serviceId,port,models,epoch:2,protocol:{},keySha256:'0'.repeat(64)});
  await a.rejects(p.open({experienceGrant:undefined,localGrant:raw}),/FOLD_POLICY_CONFLICT/);
  a.equal(p.wire.length,1);
});
check('changing the grant needs a new epoch and never backfills',async t=>{
  const p=await setup(t);await p.create();await p.send('old');await p.close();p.grant.maxOutput=250;
  await a.rejects(p.open(),/FOLD_POLICY_CONFLICT/);p.grant.epoch++;
  const h=await p.open();a.equal((await h.readRows(scope)).length,2);a((await p.send('new')).success);
  a.equal(p.wire.length,2);a.deepEqual(p.wire[1].body.messages.slice(1).map(x=>x.content),['new']);
});
check('no global authority, listeners or assistant at boot',async t=>{
  const p=await setup(t);
  for(const data of [{vcpApiKey:'test'},{vcpServerUrl:'http://127.0.0.1:9900'},{enableDistributedServer:true},{assistantEnabled:true},{enableVcpToolInjection:true}]){
    await p.write('settings.json',data);await a.rejects(p.open(),/INVALID_EXPERIENCE_CONFIG/);
  }
  a.equal(p.wire.length,0);await a.rejects(fs.stat(join(p.root,'fold-routes')),{code:'ENOENT'});
});
check('provider cannot be reused after disposal',()=>{
  const grant=grantFor(8888),provider=experienceProvider(JSON.stringify(grant));
  const scope=provider.issue(topic,{agentId:'test',topicId:'x'},grant.serviceId,1);
  const select=()=>scope.select({model:'sky',system:''});
  a.equal(select().origin,'http://127.0.0.1:8888');a.throws(()=>scope.claimRequest('http://127.0.0.1:8888/v1/models'));
  provider.dispose();a.throws(select);a.throws(()=>scope.claimRequest('http://127.0.0.1:8888/v1/chat/completions'));
});
