import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import * as fs from 'node:fs/promises';
import {fixtureModels} from '../native/model-settings.mjs';
import {parseServices} from '../native/service-channel.mjs';
import {topic} from '../native/owner.mjs';
import {openPilotPort} from '../native/session-port.mjs';
import {frame,done,toolCall,toolReply,loopback} from './fixtures/topic-loop.mjs';
import {startServices} from './fixtures/service-loop.mjs';

const check=(label,fn)=>test('S12-D '+label,{timeout:16000},fn);
const load=ref=>['vability',{action:'load',ref}];
const read=(path='elm.txt')=>['projectforge',{command:'ReadCode',projectId:'delta',path}];
const look=['rag_lookup',{query:'fog'}];
const propose=['demo_write',{projectId:'delta',path:'iris.txt',value:'amber'}];
const step=(...calls)=>({calls});
const say=(text,...calls)=>({text,calls});
const wait=(t,fn)=>t.waitFor(fn,{timeout:7000,interval:10});
const tools=r=>(r.tools??[]).map(x=>x.function.name).sort();
const receipt=r=>JSON.parse(r.messages.filter(m=>m.role==='tool').at(-1).content);
async function setup(t,steps=[],options={}) {
  const root=await fs.mkdtemp(join(tmpdir(),'pjomr-services-'));
  const agent=join(root,'Agents',topic.ownerId),store=join(root,'data');
  const api=await startServices();let p;
  t.after(async()=>{try {if(p&&!p.closed) assert(await p.drain());} finally {api.close();await fs.rm(root,{recursive:true,force:true,maxRetries:4});}});
  Object.assign(api.manifest,options.grant);
  const first=await loopback(t,(res,n)=>{
    const item=steps[n-1];
    if(item?.text) res.write(frame(item.text,null));
    if(item?.calls) res.end(toolReply(...item.calls.map(([name,args],i)=>toolCall(i,`dc_${n}_${i}`,name,args)))+done);
    else res.end(frame('final'+n,'stop')+done);
  });
  const second=await loopback(t,res=>res.end(frame('secondary','stop')+done));
  const {requests}=first;
  // Two real, disjoint loopbacks. Derive ports from the model fixture handles.
  const manifest=[first,second].map(m=>({port:Number(new URL(m.profile('test').config.baseUrl).port),key:'pjomr-s9-'+randomUUID().replaceAll('-',''),models:['shared']}));
  await fs.mkdir(agent,{recursive:true});
  const set=async(i=0,prompt='')=>{
    await fs.writeFile(join(root,'settings.json'),JSON.stringify({vcpServerUrl:'http://127.0.0.1:'+manifest[i].port,vcpApiKey:manifest[i].key}));
    await fs.writeFile(join(agent,'config.json'),JSON.stringify({topics:[{id:topic.topicId}],model:'shared',systemPrompt:prompt,contextTokenLimit:24000}));
  };
  const scope={ownerId:topic.ownerId,topicId:topic.topicId,epoch:1,role:'',model:'shared'};
  const continuity={epoch:1,enabled:true,serviceId:randomUUID()};
  const open=async()=>{
    if(p&&!p.closed) assert(await p.drain());
    const settings=fixtureModels(root,JSON.stringify(manifest),JSON.stringify(scope),options.review??'4000',undefined,undefined,JSON.stringify(api.manifest));
    p=await openPilotPort(store,undefined,{binding:topic,continuity,settings});
  };
  let seq=0;
  const submit=async(content='probe')=>{seq++;assert((await p.command('submit',{topic,trigger:'reply',message:{id:'msg_services_'+seq,role:'user',name:'U',timestamp:seq,content,attachments:[]}})).success);};
  const idle=()=>wait(t,()=>assert(!p.active));
  const disk=async()=>JSON.parse(await fs.readFile(join(store,(await fs.readdir(store)).find(n=>n.startsWith('topic-')),'history.json'),'utf8'));
  const run=async text=>{await submit(text);await idle();return (await disk()).turns.at(-1);};
  const count=name=>api.calls.filter(x=>x.op===name).length;
  await set();await open();
  return {api,requests,other:second.requests,get p(){return p;},open,set,submit,idle,run,disk,count};
}

check('14 hops, 28 IDs, per-group retirement, ordered broadcasts, approval-free read, next-only Ink',async t=>{
  const steps=[say('Reading catalog',['vability',{action:'list'}],['vability',{action:'get',ref:'project'}],load('project'),load('memory')),
    say('Fetching notes',look,read('iris.txt')),...Array.from({length:11},()=>step(read(),read()))];
  const f=await setup(t,steps);let stats;f.p.attachFinish(api=>{stats=api.stats;return {accept(){},close(){}};});
  const turn=await f.run('reef and private detail');assert.equal(turn.status,'completed');assert.equal(turn.assistant,'final14');
  assert.equal(f.requests.length,14);assert.equal(turn.cards.length,28);assert.equal(stats(turn.runId).reads,24);
  assert.equal(f.count('read'),23);assert.equal(f.count('lookup'),2);assert(f.api.calls.every(c=>c.auth));
  assert.equal(new Set(f.api.calls.map(c=>c.id)).size,f.api.calls.length);assert(!JSON.stringify(f.api.calls).includes('private detail'));
  assert.deepEqual(tools(f.requests[0]),['vability']);assert.deepEqual(tools(f.requests[1]),['projectforge','rag_lookup','vability']);
  assert.match(JSON.stringify(f.requests[0]),/D12-REF-reef-7/);assert.match(JSON.stringify(f.requests[1]),/D12-CATALOG/);
  const ids=new Set();for(const r of f.requests){const calls=r.messages.flatMap(m=>m.tool_calls??[]).map(c=>c.id);assert.deepEqual(calls,r.messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id));calls.forEach(x=>ids.add(x));}
  assert.deepEqual([...ids],turn.cards.map(c=>c.id));assert.equal(f.requests.at(-1).messages.filter(m=>m.content?.startsWith('[Fold:')).length,10);
  const segments=f.p.readRows().at(-1).assistantSegments;assert.deepEqual(segments.filter(s=>s.content).map(s=>s.content),['Reading catalog','Fetching notes','final14']);
  assert.equal(segments[5].content,'Fetching notes');assert.equal(segments[6].tool_calls[0].function.name,'rag_lookup');
  assert.doesNotMatch(JSON.stringify(await f.disk()),/D12-REF|D12-CATALOG|xxxx|pjomr-d-/);
  await f.run();assert.equal(f.requests.at(-1).messages.filter(m=>m.name==='threadfold_ink').length,1);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)),/Reading catalog|Fetching notes|D12-REF|tool_calls/);
  await f.run();assert.doesNotMatch(JSON.stringify(f.requests.at(-1)),/threadfold_ink/);
  const before=f.p.readRows();await f.open();assert.deepEqual(f.p.readRows(),before);
});
for(const [label,grant,steps,reads] of [
 ['hops',{hops:2},[step(load('project')),step(read())],0],
 ['call batch',{calls:2},[step(load('project')),step(read(),read())],0],
 ['28+1',{},[step(load('project')),step(...Array(16).fill(read())),step(...Array(12).fill(read()))],16],
 ['14+1',{},[step(load('project')),...Array(13).fill(step(read()))],12],
 ['invalid member',{},[step(load('project')),step(read(),read('../elm.txt'))],0],
 ['unloaded',{},[step(load('project'),read())],0],
 ['write alias',{},[step(load('project')),step(['projectforge',{...read()[1],command:'EditCode'}])],0],
 ['unapproved term',{},[step(load('memory')),step(['rag_lookup',{query:'ocean'}])],0],
]) check('reject whole batch: '+label,async t=>{
  const f=await setup(t,steps,{grant});assert.equal((await f.run()).status,'failed');assert.equal(f.count('read'),reads);assert.equal(f.count('lookup'),0);assert.equal(f.requests.length,steps.length);
});

for(const mode of ['redirect','timeout','500','wrong-id','foreign-key','body-size','not-json','unknown-pack','extra','path','value','version','catalog-change','read-specific','wrong-query','note-version','echo-key']) check('service failure: '+mode,async t=>{
  const readMode=['path','value','version','catalog-change','read-specific'].includes(mode);
  const f=await setup(t,[step(load('project')),step(read())],{grant:{ms:mode==='timeout'?100:2000}});
  f.api.intercept=(m,r)=>{
    if(mode==='redirect'){r.writeHead(302,{location:'http://127.0.0.1:'+f.api.manifest.ports[1]+'/v1/project/read'});r.end();return true;}
    if(mode==='timeout') return true;
    if(mode==='500'){r.writeHead(500);r.end('private diagnostics');return true;}
    if(mode==='wrong-id')m.id='other';
    if(mode==='foreign-key')m.result.packs[0].manual=f.api.manifest.keys[1];
    if(mode==='body-size'||mode==='not-json'){r.writeHead(200,{'content-type':'application/json'});r.end(mode==='body-size'?'x'.repeat(66000):'{');return true;}
    if(mode==='unknown-pack')m.result.packs[0].id='shell';
    if(mode==='extra')m.result.execute='other';
    if(mode==='path'&&m.op==='read')m.result.path='iris.txt';
    if(mode==='value'&&m.op==='read')m.result.value='82';
    if(mode==='version'&&m.op==='read')m.result.version++;
    if(mode==='catalog-change'&&m.op==='read')f.api.catalog.version++;
    if(mode==='read-specific'&&m.op==='read')m.result.stderr='private diagnostics';
    if(mode==='wrong-query'&&m.op==='lookup')m.result.query='fog';
    if(mode==='note-version'&&m.op==='lookup')m.result.version--;
    if(mode==='echo-key'&&m.op==='lookup')m.result.note=f.api.manifest.keys[0];
  };
  const turn=await f.run('reef');assert.equal(turn.status,'failed');assert.equal(f.requests.length,readMode?2:0);
  assert.equal(f.count('read'),Number(readMode));assert.doesNotMatch(JSON.stringify([f.requests,turn]),/private diagnostics|pjomr-d-/);
});

for(const mode of ['approve','deny','timeout','revoke','role','stale','altered','post-approval-expiry']) check('preview only: '+mode,async t=>{
  const f=await setup(t,[step(load('proposal')),step(propose)],{review:mode==='timeout'?'250':mode==='post-approval-expiry'?'700':'4000'});
  const key=f.p.subscribe();await f.submit();let ticket;
  for(let ack=0;!ticket&&ack<24;){const frame=await f.p.pull(key,ack);if(frame){ticket=frame.foldReview;ack++;}if(!f.p.active)break;}
  assert(ticket);assert.equal(f.count('preview'),0);
  const decide=(decision='approve',item=ticket)=>f.p.command('fold-review',{topic,ticket:item,decision});
  assert(!(await decide('approve',{...ticket,args:{...ticket.args,value:'blue'}})).success);
  if(mode==='revoke')await f.p.revokeContinuity();
  else if(mode!=='timeout') {
    if(mode==='role')await f.set(0,'changed');
    if(mode==='stale')f.api.catalog.version++;
    if(mode==='altered')f.api.intercept=m=>{if(m.op==='preview')m.result.preview.path='elm.txt';};
    if(mode==='post-approval-expiry')f.api.intercept=(m,r)=>{if(m.op==='catalog'){f.api.intercept=null;setTimeout(()=>{r.writeHead(200,{'content-type':'application/json'});r.end(JSON.stringify(m));},850);return true;}};
    assert((await decide(mode==='deny'?'deny':'approve')).success);
  }
  await f.idle();assert(!(await decide()).success);
  assert.equal(f.count('preview'),Number(['approve','altered'].includes(mode)));
  if(['revoke','role','stale','altered'].includes(mode))assert.equal(f.requests.length,2);
  else {const result=receipt(f.requests.at(-1));assert.equal(result.outcome,mode==='approve'?'simulated':mode==='deny'?'denied':'expired');if(mode==='approve')assert.deepEqual(result.preview,propose[1]);}
  assert.doesNotMatch(JSON.stringify([f.requests,f.api.calls,await f.disk()]),/nonce|expiresAt|pjomr-d-/);
});
check('new version invalidates previous Ink and refreshes capability subset',async t=>{
  const f=await setup(t,[step(load('project')),step(read('iris.txt'))]);assert.equal((await f.run()).status,'completed');
  f.api.catalog.version++;f.api.catalog.packs=[f.api.catalog.packs[1]];
  assert.equal((await f.run('fog')).status,'completed');const raw=JSON.stringify(f.requests.at(-1));assert.match(raw,/D12-REF-fog-8/);assert.doesNotMatch(raw,/threadfold_ink|iris.txt/);
});
check('other model binding gets no tools or service calls and original role change has no fallback',async t=>{
  const f=await setup(t);await f.set(1);await f.run('reef');assert.deepEqual(tools(f.other[0]),[]);await f.set(0,'ungranted');await f.run('reef');assert.deepEqual(tools(f.requests[0]),[]);assert.equal(f.api.calls.length,0);
});
check('host controls endpoint credentials, paths, review and hard limits',async t=>{
  const api=await startServices();t.after(api.close);const g=api.manifest;
  for(const change of [{calls:65},{hops:33},{ports:[1,2,3]},{keys:[...g.keys.slice(1),g.keys[2]]},{files:['../a.txt']},{terms:['http://example.invalid']},{extra:'bad'}])assert.throws(()=>parseServices(JSON.stringify({...g,...change}),[],true));
  assert.throws(()=>parseServices(JSON.stringify(g),[],false));assert.throws(()=>parseServices(JSON.stringify(g),[{origin:'http://127.0.0.1:'+g.ports[0]}],true));
});

for (const mode of ['revision','permission']) check('source '+mode+' drift after first read blocks second RPC within one batch',async t=>{
  const f=await setup(t,[step(load('project')),step(read(),read('iris.txt'))]);
  f.api.intercept=m=>{if(m.op==='read'&&f.count('read')===1){
    if(mode==='revision')f.api.catalog.version++;
    else f.api.catalog.packs=f.api.catalog.packs.filter(p=>p.id!=='project');
  }};
  const turn=await f.run();assert.equal(turn.status,'failed');assert.equal(f.count('read'),1);assert.equal(f.requests.length,2);
});
check('same version cannot return two values for a resource',async t=>{
  const f=await setup(t,[step(load('project')),step(read(),read())]);
  f.api.intercept=m=>{if(m.op==='read'&&f.count('read')===2)m.result.value++;};
  assert.equal((await f.run()).status,'failed');assert.equal(f.count('read'),2);assert.equal(f.requests.length,2);
});
for(const mode of ['stop','revoke','settings'])check(mode+' while service is waiting never forwards the held result',async t=>{
  const f=await setup(t,[step(load('project')),step(read())]);let resume;
  f.api.intercept=(m,r)=>{if(m.op==='read'){resume=()=>{r.writeHead(200,{'content-type':'application/json'});r.end(JSON.stringify(m));};return true;}};
  await f.submit();await wait(t,()=>assert(resume));
  if(mode==='stop')assert((await f.p.command('stop',{topic,reply:f.p.active,retractWithinMs:0})).success);
  if(mode==='revoke')await f.p.revokeContinuity();
  if(mode==='settings')await f.set(1);
  resume();await f.idle();assert.equal(f.requests.length,2);assert.equal(f.count('read'),1);assert.equal(f.other.length,0);
  assert.notEqual((await f.disk()).turns.at(-1).status,'completed');
});
check('temporary catalog failure does not create an implicit retry or grant',async t=>{
  const f=await setup(t);f.api.intercept=(_,r)=>{r.writeHead(503);r.end();return true;};
  assert.equal((await f.run()).status,'failed');assert.equal(f.count('catalog'),1);assert.equal(f.requests.length,0);
  f.api.intercept=null;assert.equal((await f.run('recovered')).status,'completed');assert.equal(f.requests.length,1);assert(!JSON.stringify(f.requests[0]).includes('probe'));
});
check('disabled approvals cannot be granted by catalog',async t=>{
  const f=await setup(t,[],{grant:{preview:false}});assert.equal((await f.run()).status,'failed');assert.equal(f.requests.length,0);
  f.api.catalog.packs.pop();assert.equal((await f.run()).status,'completed');assert.equal(f.count('preview'),0);
});
check('manual only authorizes declared files and capability subset',async t=>{
  const f=await setup(t,[step(load('project')),step(read())]);f.api.catalog.files=['iris.txt'];f.api.catalog.packs=[f.api.catalog.packs[0]];
  assert.equal((await f.run('reef')).status,'failed');assert.equal(f.count('lookup'),0);assert.equal(f.count('read'),0);
  assert.deepEqual(f.requests.at(-1).tools.find(x=>x.function.name==='projectforge').function.parameters.properties.path.enum,['iris.txt']);
});
check('plain progress separate from final answer, unsafe markup omitted from persisted progress',async t=>{
  const f=await setup(t,[say('正在检索，先核对目录。',load('project')),say('<script>blocked</script>',read())]);
  const turn=await f.run();assert.equal(turn.status,'completed');assert.equal(turn.cards[0].service.progress,'正在检索，先核对目录。');assert.equal(turn.cards[1].service.progress,'正在处理本批工具');
  assert.doesNotMatch(JSON.stringify(turn),/blocked/);assert.equal(turn.assistant,'final3');
});

check('small result without explicit Ink grant is never retained',async t=>{
  const f=await setup(t,[step(load('project')),step(read('iris.txt'))],{grant:{inkFiles:[]}});
  assert.equal((await f.run()).status,'completed');assert.equal(f.count('read'),1);
  assert.equal((await f.run()).status,'completed');assert.doesNotMatch(JSON.stringify(f.requests.at(-1)),/threadfold_ink|iris.txt/);
});
check('RAG capability removed after first optional term prevents second lookup and model POST',async t=>{
  const f=await setup(t);f.api.intercept=m=>{if(m.op==='lookup')f.api.catalog.packs=f.api.catalog.packs.filter(p=>p.id!=='memory');};
  assert.equal((await f.run('reef fog')).status,'failed');assert.equal(f.count('lookup'),1);assert.equal(f.requests.length,0);
});
check('changed grant at same epoch cannot resume old history',async t=>{
  const f=await setup(t);assert.equal((await f.run()).status,'completed');f.api.manifest.hops++;
  const before=f.p.readRows(),count=f.api.calls.length,doc=await f.disk();await f.open();
  assert.deepEqual(f.p.readRows(),before);
  const answer=await f.p.command('submit',{topic,trigger:'reply',message:{id:'msg_services_2',role:'user',name:'U',timestamp:2,content:'reef',attachments:[]}});
  assert.equal(answer.code,'FORBIDDEN');assert.equal(f.api.calls.length,count);assert.equal(f.requests.length,1);assert.deepEqual(await f.disk(),doc);
});
check('title source does not discover or consult any service',async t=>{
  const f=await setup(t);let source;
  f.p.attachFinish(api=>{source=api.titleSource;return {accept(){},close(){}};});
  await f.run('reef');await f.run('next');const count=f.api.calls.length;
  const task=source();assert(task);await task.generate('fog',AbortSignal.timeout(3000));
  assert.equal(f.api.calls.length,count);assert.deepEqual(tools(f.requests.at(-1)),[]);
  assert.deepEqual(f.requests.at(-1).messages.filter(x=>x.role!=='system').map(x=>x.content),['fog']);
});
check('unapproved ink path, resource mismatch and out-of-range limits rejected',async t=>{
  const api=await startServices();t.after(api.close);const g=api.manifest;
  for(const patch of [{inkFiles:['unauthorized.txt']},{terms:['../']},{calls:0},{ms:10001},{files:['iris.txt','iris.txt']},{hops:2.5}])
    assert.throws(()=>parseServices(JSON.stringify({...g,...patch}),[],true));
});

check('P1-1 stale digest rejected before read, full directory fallback still checked',async t=>{
  const f=await setup(t,[step(load('project')),step(read())]);
  let forged=false;
  f.api.intercept=m=>{if(m.op==='catalog'&&m.result.digest){forged=true;m.result.digest='0'.repeat(64)}};
  assert.equal((await f.run()).status,'failed');assert(forged);assert.equal(f.count('read'),0);
});
check('P1-1 legacy full catalog service cannot skip same-batch revocation',async t=>{
  const f=await setup(t,[step(load('project')),step(read(),read())]);f.api.fullCatalog=true;
  f.api.intercept=m=>{if(m.op==='read')f.api.catalog.version++};
  assert.equal((await f.run()).status,'failed');assert.equal(f.count('read'),1);
});

test('P1-1B consecutive tool runs, two follow-ups, restart and version rollover', {timeout:45000}, async t=>{
  const cycles=8;
  const steps=Array.from({length:cycles},()=>[
    step(load('project')),step(read('iris.txt')),{}, {}, {},
  ]).flat();
  const f=await setup(t,steps);
  const expected=[];
  for(let i=0;i<cycles;i++) {
    f.api.catalog.version=7+i;
    const base=i*5;
    const question='本轮查询-'+i;
    const turn=await f.run(question);
    assert.equal(turn.status,'completed');assert.equal(turn.cards.length,2);
    assert(f.requests[base].messages.every(m=>!m.tool_calls && m.role!=='tool' && m.name!=='threadfold_ink'));
    const last=f.requests[base+2];
    assert.deepEqual(last.messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),turn.cards.map(c=>c.id));
    assert.deepEqual(receipt(last),{projectId:'delta',path:'iris.txt',version:7+i,value:47,padding:''});
    expected.push(question,'final'+(base+3));
    for(let n=1;n<=2;n++) {
      const text='追问-'+i+'-'+n;
      const follow=await f.run(text);assert.equal(follow.status,'completed');
      const req=f.requests[base+2+n];assert.deepEqual(tools(req),['vability']);
      const ink=req.messages.filter(m=>m.name==='threadfold_ink');
      assert.equal(ink.length,n===1?1:0);
      if(n===1){
        const payload=JSON.parse(ink[0].content.split('\n').at(-1));
        assert.equal(payload.tool,'projectforge');
        assert.deepEqual(JSON.parse(payload.text),receipt(last));
      }
      const rows=req.messages.filter(m=>m.role!=='system'&&m.name!=='threadfold_ink');
      assert.deepEqual(rows.map(m=>m.content),[...expected,text]);
      assert(rows.every(m=>m.role!=='tool'&&!m.tool_calls));
      expected.push(text,follow.assistant);
    }
    if(i%2===1){const before=f.p.readRows();await f.open();assert.deepEqual(f.p.readRows(),before);}
    assert.equal(f.requests.length,base+5);
  }
  assert.equal(f.count('read'),cycles);assert.equal(f.other.length,0);
  assert.equal(new Set(f.p.readRows().map(m=>m.id)).size,cycles*6);
});
