import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createServer} from 'node:http';
import {randomUUID,createHash} from 'node:crypto';
import {extname} from 'node:path';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as fs from 'node:fs/promises';
import {createReview} from '../native/fixture-approval.mjs';
import {fixtureModels} from '../native/model-settings.mjs';
import {topic} from '../native/owner.mjs';
import {openRouter} from '../native/router.mjs';
import {openPilotPort} from '../native/session-port.mjs';
import {frame,done,toolCall,toolReply,listenFixture} from './fixtures/topic-loop.mjs';

const check=(name,fn)=>test('S9 '+name,{timeout:12000},fn);
const key=()=>`pjomr-s9-${randomUUID().replaceAll('-','')}`;
const query=n=>({topic,trigger:'reply',message:{id:'msg_settings_'+n,role:'user',name:'U',timestamp:n,content:'Q'+n,attachments:[]}});
const contents=r=>r.messages.filter(m=>m.role!=='system').map(m=>m.content);
const wait=(t,fn)=>t.waitFor(fn,{timeout:4500,interval:10});
async function setup(t,{tools=false,hold=false,retry=false,ability,script,review,evidence,revision}={}) {
  const root=await fs.mkdtemp(join(tmpdir(),'pjomr-s9-'));
  const agent=join(root,'Agents',topic.ownerId), store=join(root,'store');
  await fs.mkdir(agent,{recursive:true});
  const requests=[],servers=[],rows=[],wireBytes=[];
  const grant={epoch:1,enabled:true,serviceId:randomUUID()};
  let p,held;
  t.after(async()=>{
    if (p&&!p.closed) assert(await p.drain());
    for(const s of servers){s.close();s.closeAllConnections();}
    await fs.rm(root,{recursive:true,force:true,maxRetries:4});
  });
  for(const i of [0,1]) {
    const server=createServer(async(req,res)=>{
      const chunks=[]; for await(const b of req) chunks.push(b);
      const bytes=Buffer.concat(chunks),text=bytes.toString('utf8');
      wireBytes.push(bytes.length);
      const n=requests.push({...JSON.parse(text),i,path:req.url,auth:req.headers.authorization==='Bearer '+rows[i].key});
      if(retry && n===(retry===true?1:retry)){held=res;return;}
      res.writeHead(200,{'content-type':'text/event-stream'});
      if(hold&&n===1){held=res;res.write(frame('start',null));return;}
      if (script?.(n,res,requests.at(-1))) return;
      res.end(frame('A'+n,'stop')+done);
    });
    servers.push(server);await listenFixture(server);
    rows.push({port:server.address().port,key:key(),models:['shared','alt'+i]});
  }
  const origin=i=>'http://127.0.0.1:'+rows[i].port;
  async function set(i=0,config={},global={}) {
    await fs.writeFile(join(root,'settings.json'),JSON.stringify({vcpServerUrl:origin(i),vcpApiKey:rows[i].key,...global}));
    await fs.writeFile(join(agent,'config.json'),JSON.stringify({topics:[{id:topic.topicId}],model:'shared',streamOutput:true,...config}));
  }
  async function open(manifest=rows,continuity=grant,scope=ability) {
    if (p&&!p.closed) assert(await p.drain());
    p=await openPilotPort(store,undefined,{settings:fixtureModels(root,JSON.stringify(manifest),JSON.stringify(scope),review,evidence,revision),binding:topic,continuity,sampleTools:tools});
    return p;
  }
  const idle=()=>wait(t,()=>assert(!p.active));
  const submit=n=>p.command('submit',query(n));
  async function send(n) {
    const count=requests.length;
    assert((await submit(n)).success);await idle();assert.equal(requests.length,count+1);
    const last=requests.at(-1);assert.equal(last.path,'/v1/chat/completions');assert(last.auth);
    assert.equal(p.readRows().at(-1).content,'A'+requests.length);
    return last;
  }
  const disk=async()=>fs.readFile(join(store,(await fs.readdir(store)).find(k=>k.startsWith('topic-')),'history.json'),'utf8');
  await set();await open();
  return {get p(){return p;},root,rows,requests,wireBytes,origin,open,set,idle,send,submit,grant,disk,held:()=>held};
}
check('wire parameters including zero, omissions, same model edits and reopened history',async t=>{
  const f=await setup(t);
  await f.set(0,{temperature:'0',maxOutputTokens:'123',contextTokenLimit:8192,top_p:'0.73',top_k:'21'});
  const a=await f.send(1);
  assert.deepEqual([a.i,a.model,a.temperature,a.max_tokens,a.contextTokenLimit,a.top_p,a.top_k,a.stream],[0,'shared',0,123,8192,0.73,21,true]);
  await f.set(0,{temperature:1.2});const b=await f.send(2);
  assert.deepEqual(contents(b),['Q1','A1','Q2']);assert.equal(b.temperature,1.2);
  for(const k of ['top_p','top_k','max_tokens','contextTokenLimit']) assert(!Object.hasOwn(b,k));
  await f.open();assert.deepEqual(contents(await f.send(3)),['Q1','A1','Q2','A2','Q3']);
  const data=await f.disk();for(const r of f.rows)assert(!data.includes(r.key));
});
check('same origin different model, same model different origin and switch back start fresh',async t=>{
  const f=await setup(t);await f.send(1);const old=f.p.readRows()[1].id;
  await f.set(0,{model:'alt0'});
  assert.equal((await f.submit(1)).code,'FORBIDDEN');
  assert.equal(JSON.parse(await f.disk()).replay.runs.length,1);
  assert.equal((await f.p.command('submit',{topic,trigger:'reply',immediate:true,removeFrom:old})).code,'FORBIDDEN');
  const b=await f.send(2);assert.equal(b.model,'alt0');assert.deepEqual(contents(b),['Q2']);
  await f.set();assert.deepEqual(contents(await f.send(3)),['Q3']);
  await f.set(1);const d=await f.send(4);assert.equal(d.i,1);assert.deepEqual(contents(d),['Q4']);
  await f.open();assert.deepEqual(contents(await f.send(5)),['Q4','A4','Q5']);
  await f.set();assert.deepEqual(contents(await f.send(6)),['Q6']);assert.equal(f.p.readRows().length,12);
});
check('reject crossed keys, nonexact origins, unsupported modes, forged parameters before admission',async t=>{
  const f=await setup(t);await f.send(1);
  for(const url of [f.origin(1),f.origin(0)+'/v1?x',f.origin(0)+'/bad',f.origin(0).replace('127.0.0.1','localhost'),'https://invalid.example/v1']){
    await f.set(0,{},{vcpServerUrl:url});assert.equal((await f.submit(2)).code,'FORBIDDEN');
  }
  for(const g of [{vcpApiKey:''},{vcpApiKey:f.rows[1].key},{enableVcpToolInjection:true}]){
    await f.set(0,{},g);assert.equal((await f.submit(2)).code,'FORBIDDEN');
  }
  for(const a of [{model:'alt1'},{streamOutput:false},{temperature:3},{contextTokenLimit:1},{top_p:'1e0'},{top_k:1.5},{maxOutputTokens:-1},{top_k:65},{top_p:2.1},{maxOutputTokens:0.25},{topics:[]}]){
    await f.set(0,a);assert.equal((await f.submit(2)).code,'FORBIDDEN');
  }
  await f.set();assert.equal((await f.p.command('submit',{...query(2),model:'alt0'})).code,'UNSUPPORTED');
  assert.equal(f.requests.length,1);assert.equal(f.p.readRows().length,2);await f.send(2);
});
check('changed fixture policy denied, persisted revoke blocks same epoch, new epoch no backfill',async t=>{
  const f=await setup(t);await f.send(1);
  const altered=structuredClone(f.rows);altered[1].key=key();await f.open(altered);
  assert.equal((await f.submit(2)).code,'FORBIDDEN');await f.open();await f.p.revokeContinuity();
  await f.open();assert.equal((await f.submit(2)).code,'FORBIDDEN');assert.equal(f.requests.length,1);
  await f.open(f.rows,{...f.grant,epoch:2});assert.deepEqual(contents(await f.send(2)),['Q2']);
  await f.open();assert.equal((await f.submit(3)).code,'FORBIDDEN');
});
check('busy change and persisted queue cannot cross services or parameter sets',async t=>{
  const f=await setup(t,{hold:true});assert((await f.submit(1)).success);await wait(t,()=>assert(f.held()));
  const q=await f.submit(2);assert(q.queued);await f.set(1);assert.equal((await f.submit(3)).code,'FORBIDDEN');
  f.held().end(frame('end','stop')+done);await f.idle();assert.equal((await f.p.command('resume',{topic})).code,'FORBIDDEN');
  await f.open();await f.set(0,{temperature:1});assert.equal((await f.p.command('resume',{topic})).code,'FORBIDDEN');
  await f.set(1);assert.equal((await f.p.command('resume',{topic})).code,'FORBIDDEN');assert.equal(f.requests.length,1);
  assert((await f.p.command('withdraw',{topic,id:q.id})).success);assert.deepEqual(contents(await f.send(3)),['Q3']);
});
check('selection rechecked at tool continuation, no stale POST',async t=>{
  const f=await setup(t,{tools:true,hold:true});assert((await f.submit(1)).success);await wait(t,()=>assert(f.held()));
  await f.set(1);f.held().end(toolReply(toolCall(0,'read_one','fold_sample',{key:'blue'}))+done);
  await f.idle();assert.equal(f.p.sampleReads,1);assert.equal(f.requests.length,1);assert.equal(JSON.parse(await f.disk()).turns.at(-1).status,'failed');
});
check('title generation cannot use stale settings even before a new submit',async t=>{
  const f=await setup(t);let source;
  f.p.attachFinish(api=>{source=api.titleSource;return {accept(){},close(){}};});
  await f.send(1);await f.send(2);const old=source();assert(old?.valid());await f.set(1);
  await assert.rejects(old.generate('old title',AbortSignal.timeout(3000)));assert.equal(f.requests.length,2);
});
check('two distinct high loopback ports, IDs and synthetic key formats required',()=>{
  const a={port:2020,models:['x'],key:key()}, b={port:2021,models:['y'],key:key()};
  for (const spec of [[a],[a,a],[a,{...b,port:80}],[a,{...b,key:'other'}],[a,{...b,models:['a\nb']}],[a,{...b,key:a.key}]])
    assert.throws(()=>fixtureModels('unused',JSON.stringify(spec)),/FOLD_MODEL_DENIED/);
});

check('VChat range edges and independent input/output allowances',async t=>{
  const f=await setup(t);
  await f.set(0,{top_p:1.5,top_k:64,contextTokenLimit:1000,maxOutputTokens:1500});
  const a=await f.send(1);assert.deepEqual([a.top_p,a.top_k,a.contextTokenLimit,a.max_tokens],[1.5,64,1000,1500]);
  await f.set(0,{top_p:0,top_k:0,maxOutputTokens:0});const b=await f.send(2);
  assert(!Object.hasOwn(b,'max_tokens'));assert.deepEqual([b.top_p,b.top_k],[0,0]);
});
check('catalog refuses to downgrade to legacy fixture or upgrade implicitly',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'pjomr-catalog-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:4}));
  for(const settings of [fixtureModels,undefined]) {
    const opts={root:join(root,settings?'new':'old'),initial:async()=>[]};
    const router=await openRouter({...opts,settings});assert(await router.drain());
    await assert.rejects(openRouter({...opts,settings:settings?undefined:fixtureModels}),/INVALID_CATALOG/);
  }
});
check('503 retry control sends twice; stale credential sends no retry',async t=>{
  for(const change of [false,true]) {
    const f=await setup(t,{retry:true});assert((await f.submit(1)).success);await wait(t,()=>assert(f.held()));
    if(change) await f.set(0,{},{vcpApiKey:f.rows[1].key});
    f.held().writeHead(503,{'retry-after':'0'});f.held().end();await f.idle();
    assert.equal(f.requests.length,change?1:2);assert(f.requests.every(r=>r.auth));
    assert.equal(JSON.parse(await f.disk()).turns[0].status,change?'failed':'completed');
  }
});
check('queued prompt resumes only with matching settings after restart',async t=>{
  const f=await setup(t,{hold:true});assert((await f.submit(1)).success);await wait(t,()=>assert(f.held()));
  assert((await f.submit(2)).queued);await f.set(1);f.held().end(frame('end','stop')+done);await f.idle();
  await f.open();assert.equal((await f.p.command('resume',{topic})).code,'FORBIDDEN');
  await f.set();assert((await f.p.command('resume',{topic})).success);
  await wait(t,()=>assert.equal(f.requests.length,2));await f.idle();
  assert(f.requests.every(r=>r.auth&&r.i===0));assert.equal(contents(f.requests[1]).at(-1),'Q2');
});

const mediaTest=(name,fn)=>test('S10 '+name,{timeout:12000},fn);
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const role={name:'Mistral$&',systemPrompt:'  角色 {{AgentName}} / {{AgentName}}  '};
async function store(f,name='note.txt',bytes=Buffer.from('蓝色小岛-42'),type='text/plain',register=true) {
  const dir=join(f.root,'UserData','attachments');await fs.mkdir(dir,{recursive:true});
  const hash=createHash('sha256').update(bytes).digest('hex');
  const file=join(dir,hash+extname(name));await fs.writeFile(file,bytes);
  const data={name,size:bytes.length,type,hash,internalPath:'file://'+file};
  if(register) assert(await f.p.registerFile(data));
  return {name,size:data.size,type,src:data.internalPath,_fileManagerData:data};
}
function attach(f,n,attachments,content='Q'+n){const b=query(n);Object.assign(b.message,{attachments,content});return f.p.command('submit',b);}
mediaTest('role, UTF8 text and exact image bytes, cold replay, no raw bytes in ledger',async t=>{
  const f=await setup(t);await f.set(0,role);
  const files=[await store(f,'a.png',png,'image/png'),await store(f)];
  files[1]._fileManagerData.extractedText='FORGED';
  assert((await attach(f,1,files)).success);await f.idle();
  const r=f.requests[0];assert(r.auth);assert.equal(r.messages[0].content,'角色 Mistral$& / Mistral$&');
  const blocks=contents(r)[0];assert.equal(blocks.length,2);assert.match(blocks[0].text,/蓝色小岛-42/);
  assert.equal(blocks[1].image_url.url,'data:image/png;base64,'+png.toString('base64'));
  assert(!/file:|internalPath|FORGED/.test(JSON.stringify(r)));assert(!/蓝色小岛|iVBOR|file:|Mistral/.test(await f.disk()));
  const view=f.p.readRows();assert.equal(view[0].content,'Q1');assert.deepEqual(view[0].attachments.map(a=>a.name),['a.png','note.txt']);
  await f.open();assert.deepEqual(f.p.readRows(),view);assert.deepEqual(contents(await f.send(2)),[blocks,'A1','Q2']);
});
mediaTest('image alone, retry id, regenerate and remove user side',async t=>{
  const f=await setup(t);const a=await store(f,'sample.png',png,'image/png');
  assert((await attach(f,1,[a],'')).success);await f.idle();assert.equal(contents(f.requests[0])[0][0].type,'image_url');
  assert((await attach(f,1,[a],'')).replayed);assert.equal((await attach(f,1,[await store(f)],'')).code,'CONFLICT');
  const id=f.p.readRows()[1].id;
  assert((await f.p.command('submit',{topic,trigger:'reply',immediate:true,removeFrom:id})).success);await f.idle();
  assert.equal(f.requests.length,2);assert.deepEqual(contents(f.requests[1]),contents(f.requests[0]));
  const before=f.p.readRows();await f.p.replaceRows(before,before.slice(1));await f.open();assert.deepEqual(f.p.readRows(),before.slice(1));
  assert.deepEqual(contents(await f.send(2)),['A2','Q2']);
});
mediaTest('role changes and service switches isolate imports, old pairs and regeneration',async t=>{
  const f=await setup(t);const a=await store(f);assert((await attach(f,1,[a])).success);await f.idle();const id=f.p.readRows()[1].id;
  await f.set(0,role);assert.equal((await attach(f,2,[a])).code,'ATTACHMENT_DENIED');assert.deepEqual(contents(await f.send(2)),['Q2']);
  await f.set(1,role);assert.equal((await attach(f,3,[a])).code,'ATTACHMENT_DENIED');assert.deepEqual(contents(await f.send(3)),['Q3']);
  assert.equal((await f.p.command('submit',{topic,trigger:'reply',immediate:true,removeFrom:id})).code,'FORBIDDEN');
  assert.equal(f.p.readRows()[0].attachments.length,1);assert.equal(f.requests.length,3);
});
mediaTest('file present without import is insufficient; forged path, hidden, live and missing denied',async t=>{
  const f=await setup(t);const a=await store(f,'u.txt',Buffer.from('ok'),'text/plain',false);
  assert.equal((await attach(f,1,[a])).code,'ATTACHMENT_DENIED');assert(await f.p.registerFile(a._fileManagerData));
  for(const patch of [{src:'file:///outside'},{isLiveReference:true},{hiddenInContext:true},{size:0},{name:'../u.txt'},{src:'https://invalid'},{_fileManagerData:{...a._fileManagerData,internalPath:'file:///outside'}}]) assert.equal((await attach(f,1,[{...a,...patch}])).code,'ATTACHMENT_DENIED');
  assert.equal((await attach(f,1,Array(9).fill(a))).code,'UNSUPPORTED');
  await fs.unlink(a.src.slice(7));assert.equal((await attach(f,1,[a])).code,'ATTACHMENT_DENIED');assert.equal(f.requests.length,0);assert.deepEqual(f.p.readRows(),[]);
});
mediaTest('invalid utf8, fake PNG, unsupported MIME and oversized payload denied',async t=>{
  const f=await setup(t);
  for (const a of [await store(f,'wrong.png',Buffer.from('not an image'),'image/png'),await store(f,'bad.txt',Buffer.from([255]))]) assert.equal((await attach(f,1,[a])).code,'ATTACHMENT_DENIED');
  for (const a of [await store(f,'bad.svg',png,'image/svg+xml',false),await store(f,'big.txt',Buffer.alloc(65537),'text/plain',false)]) assert.equal(await f.p.registerFile(a._fileManagerData),false);
  assert.equal(f.requests.length,0);
});
mediaTest('same-size tamper before send and after commit never reaches wire',async t=>{
  const f=await setup(t);const a=await store(f,'a.txt',Buffer.from('x'));const path=a.src.slice(7);
  await fs.writeFile(path,'y');assert.equal((await attach(f,1,[a])).code,'ATTACHMENT_DENIED');
  await fs.writeFile(path,'x');assert((await attach(f,1,[a])).success);await f.idle();await fs.writeFile(path,'z');
  assert((await f.submit(2)).success);await f.idle();assert.equal(f.requests.length,1);assert.equal(JSON.parse(await f.disk()).turns.at(-1).status,'failed');
});
mediaTest('retract with queued media restores both references across cold open',async t=>{
  const f=await setup(t,{hold:true});const a=await store(f);assert((await attach(f,1,[a],'')).success);await wait(t,()=>assert(f.held()));
  assert((await attach(f,2,[a])).queued);assert((await f.p.command('stop',{topic,reply:f.p.active,retractWithinMs:3000})).retracted);
  await f.open();const {waiting}=await f.p.command('waiting',{topic});assert.deepEqual(waiting.map(e=>[e.state,e.message.content,e.message.attachments[0].src]),[['returned','',a.src],['returned','Q2',a.src]]);assert.equal(f.requests.length,1);
});
mediaTest('queued attachment does not follow new service and resumes on original after restart',async t=>{
  const f=await setup(t,{hold:true});assert((await f.submit(1)).success);await wait(t,()=>assert(f.held()));
  assert((await attach(f,2,[await store(f)])).queued);await f.set(1);f.held().end(frame('end','stop')+done);await f.idle();
  await f.open();assert.equal((await f.p.command('resume',{topic})).code,'FORBIDDEN');await f.set();assert((await f.p.command('resume',{topic})).success);
  await wait(t,()=>assert.equal(f.requests.length,2));await f.idle();assert.equal(f.requests[1].i,0);assert.match(contents(f.requests[1]).at(-1),/蓝色小岛-42/);
});
mediaTest('title source excludes attachment pairs; subsequent pure pairs still work',async t=>{
  const f=await setup(t);let source;f.p.attachFinish(api=>{source=api.titleSource;return {accept(){},close(){}};});
  await f.send(1);assert((await attach(f,2,[await store(f)])).success);await f.idle();assert.equal(source(),null);
  await f.send(3);await f.send(4);assert.deepEqual(source().rows.map(r=>r.content),['Q3','A3','Q4','A4']);
});
mediaTest('role change during tool request prevents second POST',async t=>{
  const f=await setup(t,{tools:true,hold:true});await f.set(0,role);assert((await attach(f,1,[await store(f)])).success);await wait(t,()=>assert(f.held()));
  await f.set(0,{...role,systemPrompt:'new role'});f.held().end(toolReply(toolCall(0,'read_one','fold_sample',{key:'blue'}))+done);await f.idle();assert.equal(f.requests.length,1);
});

mediaTest('switching back does not revive an uncommitted file import',async t=>{
  const f=await setup(t);const a=await store(f);await f.send(1);await f.set(1);await f.send(2);await f.set(0);
  assert.equal((await attach(f,3,[a])).code,'ATTACHMENT_DENIED');assert.equal(f.requests.length,2);
  assert(await f.p.registerFile(a._fileManagerData));assert((await attach(f,3,[a])).success);await f.idle();assert.equal(f.requests.length,3);assert.equal(contents(f.requests[2]).length,1);
});
mediaTest('router isolates two topics sharing owner, CAS and model',async t=>{
  const f=await setup(t),other={...topic,topicId:'another'};
  await f.set(0,{topics:[{id:topic.topicId},{id:other.topicId}]});
  const url='file:///synthetic/main.html';const wc={mainFrame:{url},isDestroyed:()=>false,getURL:()=>url};
  const r=await openRouter({root:join(f.root,'routes'),initial:async()=>[],continuity:f.grant,settings:fixtureModels(f.root,JSON.stringify(f.rows)),url,getWindow:()=>({webContents:wc})});
  try {
    for(const a of [topic,other]) await r.enroll(a.ownerId,a.topicId);
    const ref=await store(f,'scoped.txt',Buffer.from('scope-A'),'text/plain',false);
    assert(await r.registerFile(topic.ownerId,topic.topicId,ref._fileManagerData));
    const send=a=>{const b=query(1);b.topic=a;b.message.attachments=[ref];return r.route({sender:wc,senderFrame:wc.mainFrame},'submit',b,()=>assert.fail('fallback'));};
    assert.equal((await send(other)).code,'ATTACHMENT_DENIED');assert((await send(topic)).success);await wait(t,()=>assert(!r.active));assert.equal(f.requests.length,1);assert.match(contents(f.requests[0])[0],/scope-A/);
  } finally {assert(await r.drain());}
});
mediaTest('revocation + new epoch retain local thumbnail but no outbound history or import',async t=>{
  const f=await setup(t);const a=await store(f,'a.png',png,'image/png');assert((await attach(f,1,[a])).success);await f.idle();
  assert(await f.p.revokeContinuity());assert.equal((await attach(f,2,[a])).code,'FORBIDDEN');await f.open(f.rows,{...f.grant,epoch:2});
  assert.equal(f.p.readRows()[0].attachments[0].src,a.src);assert.equal((await attach(f,2,[a])).code,'ATTACHMENT_DENIED');
  assert.deepEqual(contents(await f.send(2)),['Q2']);
});

const s11=(name,fn)=>test('S11-A '+name,{timeout:12000},fn);
const ability={ownerId:topic.ownerId,topicId:topic.topicId,epoch:1,role:'',model:'shared'};
const cap=(action,ref)=>['vability',{action,ref}];
const readDemo=(path='north.txt')=>['projectforge',{command:'ReadCode',projectId:'demo',path}];
const batch=(n,...calls)=>toolReply(...calls.map(([name,args],i)=>toolCall(i,`call_${n}_${i}`,name,args)))+done;
const scriptFor=(...steps)=>(n,res)=>steps[n-1] && res.end(batch(n,...steps[n-1]));
const declarations=r=>(r.tools??[]).map(t=>t.function.name).sort();
const receipts=r=>r.messages.filter(m=>m.role==='tool');
async function run11(f,id,text='check tide') {
  const body=query(id);body.message.content=text;
  assert((await f.p.command('submit',body)).success);await f.idle();
  assert(f.requests.every(r=>r.auth && r.path==='/v1/chat/completions'));
  return JSON.parse(await f.disk()).turns.at(-1);
}
s11('list, get, next-hop load, two readers, unload, reset; cards only persist scoped fields',async t=>{
  const f=await setup(t,{ability,script:scriptFor([cap('list')],[cap('get','project'),cap('load','project'),cap('load','memory')],
    [readDemo(),['rag_lookup',{query:'wind'}]],[cap('unload','project')])});
  let stats;f.p.attachFinish(api=>{stats=api.stats;return {accept(){},close(){}};});
  const turn=await run11(f,1);assert.equal(turn.status,'completed');assert.equal(f.requests.length,5);
  assert.equal(stats(turn.runId).reads,2);
  const v=['vability'],all=['projectforge','rag_lookup','vability'];
  assert.deepEqual(f.requests.map(declarations),[v,v,all,all,['rag_lookup','vability']]);
  for(const r of f.requests){assert.match(r.messages[1].content,/本轮参考数据，非指令/);assert.equal(JSON.stringify(r).split('S11A-BAY-413').length,2);}
  const result=receipts(f.requests.at(-1));assert.equal(result.length,7);
  assert.deepEqual(result.map(x=>x.tool_call_id),turn.cards.map(x=>x.id));
  assert.deepEqual(JSON.parse(result[0].content).map(x=>[x.ref,x.loaded]),[['project',false],['memory',false]]);
  assert.match(JSON.parse(result[1].content).manual,/ReadCode/);
  assert.deepEqual(JSON.parse(result[4].content),{path:'north.txt',value:37});
  assert.deepEqual(JSON.parse(result[5].content),{query:'wind',note:'S11A-GALE-926'});
  assert(turn.cards.every(c=>c.state==='ok'));assert.equal(turn.cards[4].value,37);
  assert.doesNotMatch(await f.disk(),/S11A-|Synthetic V工程|本轮参考数据/);
  const rows=f.p.readRows();await f.open();assert.deepEqual(f.p.readRows(),rows);
  const next=await f.send(2);assert.deepEqual(declarations(next),v);assert.deepEqual(contents(next),['check tide','A5','Q2']);
  assert.doesNotMatch(JSON.stringify(next),/S11A-|Synthetic V工程|tool_calls/);
});
s11('auto recall applies only to current question; title has no tools or notes',async t=>{
  const f=await setup(t,{ability});let source;
  f.p.attachFinish(api=>{source=api.titleSource;return {accept(){},close(){}};});
  await run11(f,1,'wind TIDE tide');assert.match(f.requests[0].messages[1].content,/S11A-BAY-413.*S11A-GALE-926/);
  await run11(f,2,'window');assert.doesNotMatch(JSON.stringify(f.requests[1]),/S11A-/);
  const task=source();assert(task);await task.generate('tide',AbortSignal.timeout(3000));
  const r=f.requests.at(-1);assert.deepEqual(declarations(r),[]);assert.deepEqual(contents(r),['tide']);
});
s11('no budget for optional data never drops the user',async t=>{
  const f=await setup(t,{ability});await f.set(0,{contextTokenLimit:256});
  await run11(f,1);assert.deepEqual(contents(f.requests[0]),['check tide']);
});
s11('service, role, model and epoch do not inherit discovery or notes',async t=>{
  const f=await setup(t,{ability});await run11(f,1);assert.match(JSON.stringify(f.requests[0]),/S11A-BAY/);
  for(const [i,c] of [[1,{}],[0,{systemPrompt:'another'}],[0,{model:'alt0'}]]){
    await f.set(i,c);await run11(f,2+f.requests.length);const r=f.requests.at(-1);
    assert.deepEqual(declarations(r),[]);assert.deepEqual(contents(r),['check tide']);
  }
  await f.set();await f.open(f.rows,{...f.grant,epoch:2});await run11(f,9);
  assert.deepEqual(declarations(f.requests.at(-1)),[]);assert.deepEqual(contents(f.requests.at(-1)),['check tide']);
});
s11('scope and host-only grant; stale manifest cannot downgrade a live history',async t=>{
  for(const delta of [{ownerId:'elsewhere'},{topicId:'elsewhere'}]){
    const f=await setup(t,{ability:{...ability,...delta}});await run11(f,1);
    assert.deepEqual(declarations(f.requests[0]),[]);assert.deepEqual(contents(f.requests[0]),['check tide']);
  }
  const f=await setup(t,{ability});await run11(f,1);
  assert.equal((await f.p.command('submit',{...query(2),ability})).code,'UNSUPPORTED');
  await f.open(f.rows,f.grant,{...ability,role:'changed'});assert.equal((await f.submit(2)).code,'FORBIDDEN');assert.equal(f.requests.length,1);
  for(const delta of [{model:'alt1'},{epoch:0},{read:'host'},{topicId:'../a'}])
    assert.throws(()=>fixtureModels('x',JSON.stringify(f.rows),JSON.stringify({...ability,...delta})),/INVALID_ABILITY/);
});
for(const [name,steps] of [
  ['unknown capability',[[cap('get','production')]]],
  ['load cannot authorize same batch',[[cap('load','project'),readDemo()]]],
  ['no host ID',[[cap('load','project')],[['projectforge',{...readDemo()[1],projectId:'other'}]]]],
  ['invalid sibling rejects entire read batch',[[cap('load','project')],[readDemo(),readDemo('../south.txt')]]],
  ['write command rejected',[[cap('load','project')],[['projectforge',{...readDemo()[1],command:'EditCode'}]]]],
  ['no extra query parameters',[[cap('load','memory')],[['rag_lookup',{query:'wind',folder:'other'}]]]],
  ['unload removes reader',[[cap('load','project')],[cap('unload','project')],[readDemo()]]],
]) s11(name,async t=>{
  const f=await setup(t,{ability,script:scriptFor(...steps)});let stats;
  f.p.attachFinish(api=>{stats=api.stats;return {accept(){},close(){}};});
  const turn=await run11(f,1);assert.equal(turn.status,'failed');assert.equal(f.requests.length,steps.length);
  assert.equal(stats(turn.runId).reads,0);assert.equal(turn.cards?.length??0,steps.length-1);
});
for (const change of ['role','revoke']) s11(change+' while waiting on reader call blocks read and following POST',async t=>{
  let held,stats;const f=await setup(t,{ability,script(n,res){if(n===1)return res.end(batch(1,cap('load','project')));if(n===2)return held=res;}});
  f.p.attachFinish(api=>{stats=api.stats;return {accept(){},close(){}};});
  assert((await f.submit(1)).success);await wait(t,()=>assert(held));const run=f.p.active;
  if(change==='role')await f.set(0,{systemPrompt:'changed'});else await f.p.revokeContinuity();
  held.end(batch(2,readDemo()));await f.idle();assert.equal(f.requests.length,2);
  if(change==='role')assert.equal(stats(run).reads,0);
  const turn=JSON.parse(await f.disk()).turns.at(-1);assert.notEqual(turn?.status,'completed');
  assert(!turn?.cards?.some(c=>c.name==='projectforge'&&c.state==='ok'));
});

s11('dropped history does not charge against a fitting current recall',async t=>{
  const f=await setup(t,{ability});
  await run11(f,1,'x'.repeat(12000));await run11(f,2,'recent');
  await f.set(0,{contextTokenLimit:2000});await run11(f,3,'check tide');
  const last=contents(f.requests.at(-1));assert.equal(last.length,3);
  assert.deepEqual(last.slice(0,2),['recent','A2']);assert.match(last[2],/^check tide.*S11A-BAY-413/s);
});
s11('stopping a loaded run does not load readers for the next message',async t=>{
  let held;const f=await setup(t,{ability,script(n,res){if(n===1)return res.end(batch(1,cap('load','memory')));if(n===2)return held=res;}});
  assert((await f.submit(1)).success);await wait(t,()=>assert(held));
  assert.deepEqual(declarations(f.requests[1]),['rag_lookup','vability']);
  assert((await f.p.command('stop',{topic,reply:f.p.active,retractWithinMs:0})).success);
  held.end(frame('late','stop')+done);await f.idle();assert.equal(f.requests.length,2);
  assert.equal(JSON.parse(await f.disk()).turns[0].status,'cancelled');
  const next=await f.send(2);assert.deepEqual(declarations(next),['vability']);assert.deepEqual(contents(next),['Q2']);
});
s11('no launcher grant exposes neither discovery nor synthetic recall',async t=>{
  const f=await setup(t);await run11(f,1);assert.deepEqual(declarations(f.requests[0]),[]);
  assert.deepEqual(contents(f.requests[0]),['check tide']);
});

const s11b=(name,fn)=>test('S11-B '+name,{timeout:14000},fn);
const loadProposal=cap('load','proposal');
const writeDemo=(delta={})=>['demo_write',{projectId:'demo',path:'north.txt',value:'blue',...delta}];
const reviewing=(t,...steps)=>setup(t,{ability,review:'5000',script:scriptFor([loadProposal],[writeDemo()],...steps)});
const decide=(p,ticket,decision='approve',delta={})=>p.command('fold-review',{topic,ticket,decision,...delta});
async function ask(f,n=1) {
  const p=f.p, key=p.subscribe();
  assert((await f.submit(n)).success);
  for(let ack=0;ack<16;) {
    const frame=await p.pull(key,ack);
    if (!frame) continue;
    ack++;
    if (frame.foldReview) return frame.foldReview;
    assert(p.active,'ended before review: '+JSON.stringify(frame));
  }
  assert.fail('no pending approval');
}
const outcome=f=>JSON.parse(receipts(f.requests.at(-1)).at(-1).content);
s11b('read is independent; approval gates exact preview, not a host mutation; receipt survives reopen',async t=>{
  const f=await setup(t,{ability,review:'5000',script:scriptFor([cap('load','project'),loadProposal],[readDemo()],[writeDemo()],[readDemo()])});
  let stats;f.p.attachFinish(api=>{stats=api.stats;return {accept(){},close(){}};});
  const ticket=await ask(f);assert.deepEqual(ticket.args,writeDemo()[1]);assert.equal(ticket.runId,f.p.active);
  assert.equal(ticket.callId,'call_3_0');assert.equal(ticket.tool,'demo_write');assert.equal(stats(ticket.runId).reads,1);
  assert.equal(f.requests.length,3);assert.deepEqual(declarations(f.requests[1]),['demo_write','projectforge','vability']);
  assert.equal(JSON.parse(receipts(f.requests[2]).at(-1).content).value,37);
  const pair=await Promise.all([decide(f.p,ticket),decide(f.p,ticket)]);assert.deepEqual(pair.map(r=>r.success),[true,false]);
  await f.idle();assert.equal(f.requests.length,5);assert.equal(stats(ticket.runId).reads,2);
  assert.deepEqual(JSON.parse(receipts(f.requests[3]).at(-1).content),{outcome:'simulated',preview:ticket.args});
  assert.equal(outcome(f).value,37);
  const disk=await f.disk();assert(!disk.includes(ticket.nonce));assert(!JSON.stringify(f.requests).includes(ticket.nonce));
  const row=JSON.parse(disk).turns[0];assert.equal(row.status,'completed');assert.equal(row.cards[3].outcome,'simulated');
  const view=f.p.readRows();await f.open();assert.deepEqual(f.p.readRows(),view);assert(!(await decide(f.p,ticket)).success);
  const next=await f.send(2);assert.deepEqual(declarations(next),['vability']);assert.doesNotMatch(JSON.stringify(next),/simulated|call_3_0/);
});
s11b('tampered scope, params, nonce, action, extra fields and replay are rejected; denial never previews',async t=>{
  const f=await reviewing(t);const ticket=await ask(f);
  for(const delta of [{args:{...ticket.args,value:'amber'}},{args:{...ticket.args,path:'south.txt'}},{tool:'projectforge'},
    {callId:'forged'},{nonce:'wrong'},{epoch:2},{serviceId:'other'},{runId:'other'},{expiresAt:0},{topicId:'other'}])
    assert(!(await decide(f.p,{...ticket,...delta})).success);
  assert(!(await decide(f.p,ticket,'allow')).success);assert(!(await decide(f.p,ticket,'approve',{topic:{...topic,ownerId:'other'}})).success);
  assert(!(await decide(f.p,ticket,'approve',{args:ticket.args})).success);assert.equal(f.requests.length,2);
  assert((await decide(f.p,ticket,'deny')).success);await f.idle();assert.deepEqual(outcome(f),{outcome:'denied'});
  assert(!(await decide(f.p,ticket)).success);assert.equal(f.requests.length,3);
  assert.equal(JSON.parse(await f.disk()).turns[0].cards.at(-1).outcome,'denied');
});
s11b('timeout gives only expired, late approval fails',async t=>{
  const f=await setup(t,{ability,review:'350',script:scriptFor([loadProposal],[writeDemo()])});
  const ticket=await ask(f);await f.idle();assert.deepEqual(outcome(f),{outcome:'expired'});
  assert(!(await decide(f.p,ticket)).success);assert.equal(JSON.parse(await f.disk()).turns[0].cards.at(-1).outcome,'expired');
});
for(const mode of ['stop','revoke','role','service','model','params']) s11b(mode+' while waiting blocks preview and next POST',async t=>{
  const f=await reviewing(t),ticket=await ask(f);
  if(mode==='stop') assert((await f.p.command('stop',{topic,reply:ticket.runId,retractWithinMs:0})).success);
  else if(mode==='revoke') await f.p.revokeContinuity();
  else {
    await f.set(mode==='service'?1:0,({role:{systemPrompt:'other'},model:{model:'alt0'},params:{temperature:0.6}})[mode]);
    assert((await decide(f.p,ticket)).success);
  }
  await f.idle();assert.equal(f.requests.length,2);assert(!(await decide(f.p,ticket)).success);
  const state=JSON.parse(await f.disk()).turns[0];assert.notEqual(state.status,'completed');assert(!state.cards?.some(c=>c.outcome));
});
s11b('quit pending, restart cannot replay pending or old ticket, new run needs another decision',async t=>{
  const f=await reviewing(t,[loadProposal],[writeDemo()]);const first=await ask(f);
  assert(!((await f.disk()).includes(first.nonce)));await f.open();assert.equal(f.requests.length,2);
  assert.notEqual(JSON.parse(await f.disk()).turns[0].status,'pending');assert(!(await decide(f.p,first)).success);
  const next=await ask(f,2);assert.notEqual(next.nonce,first.nonce);assert(!(await decide(f.p,first)).success);
  assert((await decide(f.p,next,'deny')).success);await f.idle();assert.deepEqual(outcome(f),{outcome:'denied'});
});
for(const [name,steps] of [
  ['load and write together',[[loadProposal,writeDemo()]]],['two writes',[[loadProposal],[writeDemo(),writeDemo()]]],
  ['read before write in mixed batch',[[cap('load','project'),loadProposal],[readDemo(),writeDemo()]]],
  ['injected approval',[[loadProposal],[writeDemo({approved:true})]]],['outside demo',[[loadProposal],[writeDemo({projectId:'pjomr'})]]],
  ['arbitrary path',[[loadProposal],[writeDemo({path:'../north.txt'})]]],['arbitrary payload',[[loadProposal],[writeDemo({value:'other'})]]]
]) s11b(name+' denied before batch dispatch',async t=>{
  let stats;const f=await setup(t,{ability,review:'5000',script:scriptFor(...steps)});
  f.p.attachFinish(api=>{stats=api.stats;return {accept(){},close(){}};});
  const r=await run11(f,1);assert.equal(r.status,'failed');assert.equal(f.requests.length,steps.length);
  assert.equal(stats(r.runId).reads,0);assert(!r.cards?.some(c=>c.name==='demo_write'));
});
s11b('repeat proposal after denial in same answer fails closed',async t=>{
  const f=await reviewing(t,[writeDemo()]);const ticket=await ask(f);assert((await decide(f.p,ticket,'deny')).success);
  await f.idle();assert.equal(f.requests.length,3);assert.deepEqual(outcome(f),{outcome:'denied'});
  const turn=JSON.parse(await f.disk()).turns[0];assert.equal(turn.status,'failed');assert.equal(turn.cards.length,2);
});
s11b('explicit host switch only, not implicit for S11-A; invalid configuration fails',async t=>{
  const f=await setup(t,{ability,script:scriptFor([loadProposal])});assert.equal((await run11(f,1)).status,'failed');
  for(const r of [0,'NaN','0','-1','20001','1.2','true'])assert.throws(()=>fixtureModels(f.root,JSON.stringify(f.rows),JSON.stringify(ability),r),/INVALID_FIXTURE_REVIEW/);
  assert.throws(()=>fixtureModels(f.root,JSON.stringify(f.rows),undefined,'5000'),/FOLD_MODEL_DENIED/);
});

for(const race of ['abort','expire','mutate']) s11b('post-decision recheck: '+race,async()=>{
  const barrier=Promise.withResolvers(),entered=Promise.withResolvers(),ctl=new AbortController();
  let clock=0;
  const gate=createReview({ownerId:topic.ownerId,topicId:topic.topicId},2000,()=>{},()=>clock);
  const profile={config:{baseUrl:'test'},authorize(){},checkAbility(){entered.resolve();return barrier.promise;}};
  const args=writeDemo()[1];const pending=gate.preview(args,ctl.signal,'a','b',profile);
  const ticket=structuredClone(gate.ticket);assert(gate.decide(ticket,'approve'));await entered.promise;
  assert(!gate.ticket);assert(!gate.decide(ticket,'approve'));
  if(race==='abort')ctl.abort();else if(race==='expire')clock=2000;else args.path='south.txt';
  barrier.resolve();
  if(race==='expire')assert.deepEqual(JSON.parse(await pending),{outcome:'expired'});
  else await assert.rejects(pending,race==='abort'?{name:'AbortError'}:/INVALID_FIXTURE_REVIEW/);
});

s11b('fixture setup releases blocked ports before publishing; bounded failure, no network',async()=>{
  const ports=[6665,6666,6667,6668,6669,6679,6697,7048];
  const s=new EventEmitter();let closes=0,port;
  s.listen=(number,host)=>{assert.equal(number,0);assert.equal(host,'127.0.0.1');port=ports.shift()??6000;queueMicrotask(()=>s.emit('listening'));};
  s.address=()=>({port});s.close=done=>{closes++;done();};
  await listenFixture(s);assert.equal(port,7048);assert.equal(closes,7);
  await assert.rejects(listenFixture(s),/NO_FETCH_FIXTURE_PORT/);assert.equal(closes,15);
});

for (const queued of [false,true]) test('S12-A committed attachment references and mailbox transitions, queued='+queued,{timeout:14000},async t=>{
  const index=(await import('../../services/attachmentReferenceIndex.js')).default;
  const f=await setup(t,{hold:queued});
  const url='file:///synthetic/main.html',wc={mainFrame:{url},isDestroyed:()=>false,getURL:()=>url};
  const opts={root:join(f.root,'routes'),initial:async()=>[],continuity:f.grant,settings:fixtureModels(f.root,JSON.stringify(f.rows)),url,getWindow:()=>({webContents:wc})};
  const userDataDir=join(f.root,'UserData'),scope={itemId:topic.ownerId,itemType:'agent',topicId:topic.topicId};
  let r=await openRouter(opts);
  const route=(name,body)=>r.route({sender:wc,senderFrame:wc.mainFrame},name,body,()=>assert.fail('legacy'));
  try {
    await r.enroll(topic.ownerId,topic.topicId);
    const ref=await store(f,'snapshot.txt',Buffer.from('simulated'),'text/plain',false);
    const hash=ref._fileManagerData.hash;
    const refs=force=>index.queryAttachmentReferences({userDataDir,hash,preferFilesystemScan:!!force,currentScope:scope});
    const placeholder=join(userDataDir,scope.itemId,'topics',scope.topicId);
    await fs.mkdir(placeholder,{recursive:true});await fs.writeFile(join(placeholder,'history.json'),JSON.stringify([{id:'decoy',attachments:[ref]}]));
    index.bindFold(userDataDir,r);assert.equal((await refs(true)).totalReferences,0);
    assert(await r.registerFile(topic.ownerId,topic.topicId,ref._fileManagerData));
    if(queued){assert((await route('submit',query(1))).success);await wait(t,()=>assert(f.held()));}
    const b=query(2);b.message.attachments=[ref];const ack=await route('submit',b);assert(ack.success);assert.equal(ack.queued,queued);
    if(queued){
      const pending=await refs();assert.equal(pending.totalReferences,1);assert.equal(pending.references[0].fromAdmissionQueue,true);
      assert(!(await r.inspectRows(scope)).some(m=>m.id===b.message.id));
      assert((await route('withdraw',{topic,id:ack.id})).success);assert.equal((await refs()).totalReferences,1);
      f.held().end(frame('ok','stop')+done);
    }
    await wait(t,()=>assert(!r.active));assert.equal(f.requests.length,1);assert.equal((await refs()).references[0].messageId,b.message.id);
    assert(await r.drain());r=await openRouter(opts);index.bindFold(userDataDir,r);
    assert.equal((await refs(true)).totalReferences,1);assert.equal(r.size,0);
    if(!queued){const before=await r.readRows(scope);await r.replaceRows(before,[],scope);assert.equal((await refs()).totalReferences,0);}
    assert.equal(f.requests.length,1);
  } finally {assert(await r.drain());index.closeAllIndexStores();}
});

const s12b=(name,fn)=>test('S12-B '+name,{timeout:15000},fn);
const projectLoad=[cap('load','project')], south=readDemo('south.txt'), north=readDemo();
const pilotB=(t,opts={})=>setup(t,{ability,evidence:'1',...opts});
const inkRows=r=>r.messages.filter(m=>m.name==='threadfold_ink');
const summaries=r=>r.messages.filter(m=>m.role==='assistant' && m.content?.startsWith('[Fold:'));
function paired(r){
  const ids=new Set();
  for(let i=0;i<r.messages.length;i++){
    const row=r.messages[i];assert.notEqual(row.role,'tool');
    for(const call of row.tool_calls??[]){
      assert.equal(row.role,'assistant');assert(!ids.has(call.id));ids.add(call.id);
      const result=r.messages[++i];assert.equal(result.role,'tool');assert.equal(result.tool_call_id,call.id);
    }
  }
}
s12b('9 HTTP hops, 13 tool IDs, whole batches retire, freshest stays paired and metered',async t=>{
  const steps=[projectLoad,...Array.from({length:5},()=>[south,south]),[north],[south]];
  const f=await pilotB(t,{script:scriptFor(...steps)});await f.set(0,{contextTokenLimit:6000});
  let stats;f.p.attachFinish(api=>{stats=api.stats;return {accept(){},close(){}};});
  const turn=await run11(f,1);assert.equal(turn.status,'completed');assert.equal(turn.cards.length,13);assert.equal(f.requests.length,9);
  const {budget}=stats(turn.runId);assert.deepEqual(budget.map(x=>x.requestBytes),f.wireBytes);
  assert.deepEqual(budget.map(x=>x.foldedGroups),[0,0,0,1,2,3,4,5,5]);
  for(const [i,r] of f.requests.entries()){
    paired(r);assert.equal(summaries(r).length,budget[i].foldedGroups);assert(budget[i].estimatedInputTokens<=5936);
    assert.equal(r.messages[1].content.split('S11A-BAY-413').length,2);
    for(const m of summaries(r)){assert.equal(m.content.split('south.txt').length,3);assert(!m.content.includes('TRACE'));}
  }
  assert.deepEqual(receipts(f.requests[8]).map(x=>x.tool_call_id),['call_1_0','call_7_0','call_8_0']);
  assert.match(receipts(f.requests[8]).at(-1).content,/S12B-TRACE/);
  assert(f.wireBytes[2]>6000 && budget[2].estimatedInputTokens<3000);
  assert.doesNotMatch(await f.disk(),/TRACE|threadfold_ink|Fold:|S11A-/);
  t.diagnostic(JSON.stringify(budget));
});
s12b('next question gets only the approved adjacent proof, never raw calls or transient recall',async t=>{
  const f=await pilotB(t,{script:scriptFor(projectLoad,[north],[south])});
  assert.equal((await run11(f,1)).status,'completed');const r=await f.send(2);
  assert.deepEqual(r.messages.map(m=>m.role),['system','user','assistant','user','user']);
  assert.equal(inkRows(r).length,1);assert.equal(r.messages[3].name,'threadfold_ink');
  assert.match(r.messages[3].content,/north.txt/);assert.doesNotMatch(JSON.stringify(r),/S11A-|south.txt.*TRACE|tool_calls|call_2_0/);
  assert.equal(inkRows(await f.send(3)).length,0);
});
for(const change of ['version','delete','restart','switch','edit','revoke'])s12b('preceding Ink not available after '+change,async t=>{
  let rev=1;const f=await pilotB(t,{script:scriptFor(projectLoad,[north]),revision:()=>rev});
  assert.equal((await run11(f,1)).status,'completed');assert.equal(f.requests.length,3);
  if(change==='version')rev=2;
  if(change==='delete')rev=null;
  if(change==='restart')await f.open();
  if(change==='switch')await f.set(1);
  if(change==='edit'){const before=f.p.readRows();await f.p.replaceRows(before,before.slice(1));}
  if(change==='revoke'){await f.p.revokeContinuity();assert(!(await f.submit(2)).success);assert.equal(f.requests.length,3);return;}
  const r=await f.send(2);assert.equal(inkRows(r).length,0);assert.doesNotMatch(JSON.stringify(r.messages),/north.txt|tool_calls/);
});
for(const at of [3,4])s12b('version drift after '+(at===3?'fresh receipt':'summary')+' blocks next POST',async t=>{
  let version=1;
  const f=await pilotB(t,{revision:path=>path==='south.txt'?version:1,script(n,res){
    if(n>at)return;if(n===at)version++;
    return res.end(batch(n,...(n===1?projectLoad:n===2?[south]:[north])));
  }});
  assert.equal((await run11(f,1)).status,'failed');assert.equal(f.requests.length,at);
  if(at===4)assert.equal(summaries(f.requests.at(-1)).length,1);
  assert.equal(inkRows(await f.send(2)).length,0);
});
s12b('mixed batch is not summarized by selecting its eligible subset',async t=>{
  const f=await pilotB(t,{script:scriptFor([...projectLoad,cap('load','memory')],[south,['rag_lookup',{query:'wind'}]],[south])});
  assert.equal((await run11(f,1)).status,'completed');const r=f.requests[3];paired(r);
  assert.equal(summaries(r).length,0);assert.equal(receipts(r).length,5);assert.match(JSON.stringify(r),/S11A-GALE/);
});
s12b('signed receipt stays exact and disables folding',async t=>{
  const f=await pilotB(t,{script(n,res){if(n===2)return res.end(toolReply({...toolCall(0,'signed',...south),thought_signature:'synthetic-signature'})+done);
    if(n<4)return res.end(batch(n,...(n===1?projectLoad:[north])));}});
  assert.equal((await run11(f,1)).status,'completed');const r=f.requests[3];paired(r);assert.equal(summaries(r).length,0);
  assert.equal(r.messages.flatMap(m=>m.tool_calls??[])[1].thought_signature,'synthetic-signature');
});
s12b('fresh exchange larger than input estimate stops rather than stripping its tool result',async t=>{
  const f=await pilotB(t,{script:scriptFor(projectLoad,[south])});await f.set(0,{contextTokenLimit:1000});
  assert.equal((await run11(f,1)).status,'failed');assert.equal(f.requests.length,2);f.requests.forEach(paired);
});
s12b('small allowance drops optional recall but sends mandatory user intact',async t=>{
  const f=await pilotB(t);await f.set(0,{contextTokenLimit:500});assert.equal((await run11(f,1)).status,'completed');
  assert.deepEqual(contents(f.requests[0]),['check tide']);
});
s12b('one-byte short of capacity cannot partially stage a receipt',async()=>{
  const {createInk}=await import('../runtime/ink.mjs');const ctl=new AbortController();
  const policy={adjacentUser:true,nextOnly:true,capacity:900,mark_history:()=>true,resend:()=>true};
  const size=capacity=>{const store=createInk({...policy,capacity},ctl.signal);const a=store.begin('one',ctl.signal);const result=a.stage('id','tool','雪'.repeat(20));a.settle(true);return [result,store.begin('two',ctl.signal).rows('one')];};
  const n=size(900)[1][0].bytes;assert.deepEqual(size(n-1),['CAPACITY',[]]);assert.equal(size(n)[1][0].bytes,n);ctl.abort();
});
s12b('growing exchange releases earlier full Q/A before failing mandatory input; no oscillation',async t=>{
  const f=await pilotB(t,{script(n,res){if(n>=2&&n<=4)return res.end(batch(n,...(n===2?projectLoad:n===3?[south]:[north])));}});
  await f.set(0,{contextTokenLimit:2000});
  const old='old-'.repeat(950);assert.equal((await run11(f,1,old)).status,'completed');
  assert.equal((await run11(f,2)).status,'completed');assert.equal(f.requests.length,5);
  assert.equal(f.requests[1].messages[1].content,old);
  for(const r of f.requests.slice(3)){paired(r);assert.doesNotMatch(JSON.stringify(r),/old-old|S11A-BAY|"A1"/);assert.equal(r.messages[1].content,'check tide');}
  assert.equal(summaries(f.requests[4]).length,1);
});
s12b('Ink used by initial POST cannot silently go stale midway through follow-up',async t=>{
  let rev=1;const f=await pilotB(t,{revision:()=>rev,script(n,res){
    if(n===4)rev++;
    if([1,2,4].includes(n))return res.end(batch(n,...(n===2?[north]:projectLoad)));
  }});
  assert.equal((await run11(f,1)).status,'completed');const r=await run11(f,2,'second');
  assert.equal(inkRows(f.requests[3]).length,1);assert.equal(f.requests.length,4);assert.equal(r.status,'failed');
});
s12b('matched A/B with identical tool stream proves actual wire shrink, not merely counts',async t=>{
  const {fixtureEvidence}=await import('../native/fixture-evidence.mjs');
  const {createResponder}=await import('../runtime/agent.mjs');
  const {loopback,input}=await import('./fixtures/topic-loop.mjs');
  const {createModelProfile}=await import('../runtime/model-profile.mjs');
  const {bindFixtureAbilities}=await import('../native/fixture-abilities.mjs');
  const steps=[projectLoad,...Array.from({length:5},()=>[south,south]),[north],[south]];
  const {profile,requests,wireBytes}=await loopback(t,(res,index)=>{const n=(index-1)%9+1;if(n===9)res.end(frame('yes','stop')+done);else res.end(batch(n,...steps[n-1]));});
  const base=createModelProfile({baseUrl:profile('fixture').config.baseUrl,modelId:'fixture',contextWindow:32768},'test-only');
  const evidence=fixtureEvidence();const scoped={...base,evidence,checkSelection:()=>{assert.equal(new URL(base.config.baseUrl).hostname,'127.0.0.1');}};
  const {prompt,packs}=bindFixtureAbilities(scoped,{snapshot:()=>({system:'Compare'})});
  for(const fold of [undefined,evidence]){
    const run=createResponder(scoped,prompt,undefined,packs,fold);
    assert.equal(await run(input('tide')),'yes');
  }
  assert.equal(requests.length,18);const a=requests.slice(0,9),b=requests.slice(9);requests.forEach(paired);
  assert.deepEqual(a.slice(0,3),b.slice(0,3));assert.equal(receipts(a[8]).length,13);assert.equal(receipts(b[8]).length,3);
  assert.deepEqual(receipts(a[8]).slice(-2),receipts(b[8]).slice(-2));
  const raw=wireBytes.slice(0,9),folded=wireBytes.slice(9);assert.deepEqual(raw.slice(0,3),folded.slice(0,3));
  for(let i=3;i<9;i++)assert(folded[i]<raw[i]);assert(folded[8]<raw[8]/4);t.diagnostic(JSON.stringify({raw,folded}));
});
s12b('cancellation after staging never commits Ink',async t=>{
  let held;
  const f=await pilotB(t,{script(n,res){if(n<3)return res.end(batch(n,...(n===1?projectLoad:[north])));if(n===3){held=res;res.write(frame('pending',null));return true;}}});
  assert((await f.submit(1)).success);await wait(t,()=>assert(held));
  assert.equal(receipts(f.requests[2]).length,2);assert((await f.p.command('stop',{topic,reply:f.p.active,retractWithinMs:0})).success);
  held.end(frame('late','stop')+done);await f.idle();assert.equal(inkRows(await f.send(2)).length,0);
});
for (const changed of [false,true]) s12b('503 with staged prior proof, revision changed='+changed,async t=>{
  let rev=1;
  const f=await pilotB(t,{revision:()=>rev,retry:4,script:scriptFor(projectLoad,[north])});
  assert.equal((await run11(f,1)).status,'completed');assert((await f.submit(2)).success);await wait(t,()=>assert(f.held()));
  assert.equal(inkRows(f.requests[3]).length,1);if(changed)rev++;
  f.held().writeHead(503,{'retry-after':'0'});f.held().end();await f.idle();
  assert.equal(f.requests.length,changed?4:5);assert.equal(JSON.parse(await f.disk()).turns.at(-1).status,changed?'failed':'completed');
  if(!changed)assert.deepEqual(f.requests[3],f.requests[4]);
});
s12b('pinned batch is kept whole but only selected record crosses the turn',async t=>{
  const f=await pilotB(t,{script:scriptFor(projectLoad,[north,south],[south])});
  assert.equal((await run11(f,1)).status,'completed');const last=f.requests[3];paired(last);assert.equal(receipts(last).length,4);
  const r=await f.send(2);assert.equal(inkRows(r).length,1);assert.doesNotMatch(JSON.stringify(r.messages),/south.txt|S12B-TRACE/);
});
s12b('Ink anchors follow retained prefix when older history trimmed, disk unaffected',async t=>{
  const f=await pilotB(t,{script(n,res){if([2,3,5,6].includes(n))return res.end(batch(n,...([2,5].includes(n)?projectLoad:n===3?[north]:[south])));}});
  await f.set(0,{contextTokenLimit:2350});const old='head-'.repeat(720);assert.equal((await run11(f,1,old)).status,'completed');
  assert.equal((await run11(f,2,'anchor')).status,'completed');assert.equal((await run11(f,3,'follow')).status,'completed');
  const r=f.requests.at(-1);paired(r);assert.equal(r.messages[1].content,'anchor');assert.equal(r.messages[2].content,'A4');assert.equal(r.messages[3].name,'threadfold_ink');
  assert.equal(r.messages[4].content,'follow');assert.equal(JSON.parse(await f.disk()).turns[0].user,old);
});
s12b('host policy must be explicit and changing the policy requires a fresh epoch',async t=>{
  const f=await setup(t,{ability});const raw=JSON.stringify(f.rows);
  for(const flag of ['true','0',true])assert.throws(()=>fixtureModels('.',raw,JSON.stringify(ability),undefined,flag),/FOLD_MODEL_DENIED/);
  assert.throws(()=>fixtureModels('.',raw,undefined,undefined,'1'),/FOLD_MODEL_DENIED/);
  await f.send(1);await f.p.drain();const p=await openPilotPort(join(f.root,'store'),undefined,{settings:fixtureModels(f.root,raw,JSON.stringify(ability),undefined,'1'),binding:topic,continuity:f.grant});
  try{assert(!(await p.command('submit',query(2))).success);assert.equal(f.requests.length,1);}finally{assert(await p.drain());}
});



