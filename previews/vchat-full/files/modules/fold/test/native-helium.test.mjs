import test from 'node:test';
import {encodeRequest} from '../runtime/request-adapter.mjs';
import {wireEstimate} from '../runtime/context.mjs';
import a from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {sealHeliumGrant,consumeHeliumGrant} from '../native/helium-provider.mjs';
import {openConfiguredFold} from '../native/deployment.mjs';
import {sandbox,fakeStorage,endpoint,model,grant,scope,topic} from './fixtures/helium.mjs';
import {frame,done,toolCall,toolReply,toolNames} from './fixtures/topic-loop.mjs';
const check=(name,f)=>test('E2-A '+name,{timeout:12000},f);
const receipt=raw=>new Response(raw+done,{headers:{'content-type':'text/event-stream'}});
const reply=()=>receipt(frame('done','stop'));
const signature='c2lnLW9wYXF1ZQ==';
const signer=()=>({...toolCall(0,'c1','calculator',{op:'add',a:1,b:2}),extra_content:{google:{thought_signature:signature}}});
const input=()=>Buffer.from('synthetic-'+randomUUID());
for(const stream of [true,false]) check('signed parallel batch, follow-up and restart stream='+stream,async t=>{
  const p=await sandbox(t,(init,n,b)=>{
    const message={role:'assistant',content:'ok'};
    if(n===1) Object.assign(message,{content:null,reasoning_content:'opaque-test-reason',tool_calls:[signer(),{...toolCall(1,'c2','sample_lookup',{key:'reef'}),thought_signature:'other-demo-signature'}]});
    const finish_reason=n===1?'tool_calls':'stop';
    if(b.stream)return receipt('data: '+JSON.stringify({choices:[{index:0,delta:message,finish_reason}]})+'\n\n');
    return Response.json({choices:[{index:0,message,finish_reason}]});
  });
  await p.save({streamOutput:stream});const h=await p.create();a.deepEqual(h.experienceModels,[model]);
  a.equal(p.storage.opens,0);a((await p.send('计算')).success);a.equal(p.wire.length,2);a.equal(p.storage.opens,2);
  const rows=p.wire[1].body.messages,assistant=rows.at(-3);a.equal(assistant.role,'assistant');
  a.equal(assistant.tool_calls[0].extra_content.google.thought_signature,signature);
  a.equal(assistant.tool_calls[1].thought_signature,'other-demo-signature');a.equal(assistant.reasoning_content,'opaque-test-reason');
  a.deepEqual(rows.slice(-2).map(m=>[m.tool_call_id,JSON.parse(m.content).result]),[['c1',3],['c2',62]]);
  const local=await h.readRows(scope);a.equal(local.length,2);a(!/opaque-test-reason|thought_signature|other-demo-signature/.test(JSON.stringify(local)));
  await p.send('追问');const cold=await p.open();await p.send('再追问');a.equal(p.wire.length,4);a.equal((await cold.readRows(scope)).length,6);
  for(const {body,ok} of p.wire){a(ok);a.equal(body.stream,stream);a.equal(body.max_tokens,512);a.equal(body.top_p,0.8);a.equal(body.temperature,0);
    a.deepEqual(toolNames(body),['calculator','current_time','sample_lookup']);
    a.deepEqual(Object.keys(body).sort(),['model','messages','stream','max_tokens','temperature','top_p','tools',...(stream?['stream_options']:[])].sort());}
  a.deepEqual(p.wire.at(-1).body.messages.slice(1).map(x=>x.content),['计算','ok','追问','ok','再追问']);
  a(!/opaque-test-reason|thought_signature|tool_calls/.test(JSON.stringify(p.wire.slice(2))));
  await p.close();await p.verifyDisk(signature,'other-demo-signature','opaque-test-reason');
});
for(const patch of [{maxRequests:13},{maxOutput:8193},{maxInput:32769},{epoch:0},{origin:'http://127.0.0.1'},{key:'in-config'},{model:'other'},{interrupt:true}])
  check('reject policy '+Object.keys(patch)[0],()=>{const b=input();a.throws(()=>sealHeliumGrant({...grant(),...patch},b,fakeStorage()),/INVALID_HELIUM/);a(b.every(x=>!x));});
check('no plaintext fallback or secret-bearing exceptions',()=>{
  for(const patch of [{available:false},{encryptString:v=>Buffer.from(v)},{encryptString:v=>{throw Error(v)}}]){
    const b=input();a.throws(()=>sealHeliumGrant(grant(),b,Object.assign(fakeStorage(),patch)),{message:'INVALID_HELIUM_GRANT'});a(b.every(x=>!x));
  }
});
check('issuer accepts exact POST address only, ticket is one-use, revoke closes authorization',()=>{
  const p=grant(),storage=fakeStorage(),ticket=sealHeliumGrant(p,input(),storage),provider=consumeHeliumGrant(ticket);
  a.throws(()=>consumeHeliumGrant(ticket));a.throws(()=>consumeHeliumGrant(structuredClone({})));a(!JSON.stringify(provider).includes('synthetic-'));
  const s=provider.issue(topic,{agentId:'a',topicId:'t'},p.serviceId,1);
  for(const address of [endpoint+'/',endpoint+'?q=1',endpoint.replace('https:','http:'),endpoint.replace('gateway.','other.'),endpoint.replace('chat/completions','models'),endpoint.replace('chat/completions','interrupt')])a.throws(()=>s.claimRequest(address));
  a.equal(storage.opens,0);ticket.revoke();a.throws(()=>s.claimRequest(endpoint));a.equal(storage.opens,0);
});
check('invalid or changed protected storage fails before fetch',async t=>{
  const p=await sandbox(t,reply);await p.create();p.storage.decryptString=()=>input().toString();await p.send('x');a.equal(p.wire.length,0);await p.verifyDisk();
});
check('no grant via a settings file, E1 or environment',async t=>{
  const p=await sandbox(t,reply);await a.rejects(openConfiguredFold(p.context,p.env));await a.rejects(p.open({experienceGrant:'{}'}));
  await a.rejects(openConfiguredFold({...p.context,heliumGrant:{}},p.env));await a.rejects(p.open({localGrant:'{}'}));a.equal(p.wire.length,0);a.equal(p.storage.opens,0);
});
check('global settings, mismatched model and forbidden modules cannot borrow authority',async t=>{
  const p=await sandbox(t,reply),h=await p.create();a.equal((await h.deliver({topic})).success,false);a.equal(await h.registerFile(),false);
  for(const patch of [{vcpServerUrl:endpoint},{vcpApiKey:'example'},{enableDistributedServer:true},{assistantEnabled:true},{enableVcpToolInjection:true}]){
    await p.write('settings.json',patch);a.equal((await p.send('no')).success,false);
  }
  await p.write('settings.json',{});await p.save({model:model+'-high'});a.equal((await p.send('no')).success,false);
  await p.save({model,top_p:1.1});a.equal((await p.send('no')).success,false);a.equal(p.wire.length,0);a.equal(p.storage.opens,0);
});
check('budget across topics, tool continuation and restart require fresh grant',async t=>{
  const p=await sandbox(t,(_,i)=>i===1?receipt(toolReply(signer())):reply());p.policy.maxRequests=2;
  await p.create();await p.enroll('second');await p.send('tool');await p.send('no',{...topic,topicId:'second'});a.equal(p.wire.length,2);a.equal(p.storage.opens,2);
  const ticket=p.ticket;await p.close();await a.rejects(openConfiguredFold({...p.context,heliumGrant:ticket},p.env));
});
check('503 retry consumes budget, no thirteenth request',async t=>{
  const p=await sandbox(t,(_,n)=>n===1?new Response('',{status:503,headers:{'retry-after':'0'}}):reply());await p.create();
  for(let i=0;i<12;i++)await p.send('daily-'+i);
  a.equal(p.wire.length,12);a.equal(p.storage.opens,12);a.deepEqual(p.wire[0],p.wire[1]);a.equal(p.wire.at(-1).body.messages.at(-1).content,'daily-10');
});
check('oversized current question rejected before unsealing credential',async t=>{
  const p=await sandbox(t,reply);await p.create();await p.send('海'.repeat(5000));a.equal(p.wire.length,0);a.equal(p.storage.opens,0);
});
check('redirect is not followed',async t=>{const p=await sandbox(t,()=>new Response('',{status:307,headers:{location:'https://example.invalid/'}}));const h=await p.create();await p.send('hello');a.equal(p.wire.length,1);a.equal((await h.readRows(scope)).length,1);});
check('conflicting signatures prevent execution and continuation',async t=>{
  const p=await sandbox(t,()=>receipt(toolReply({...signer(),thought_signature:'different'})));const h=await p.create();await p.send('x');a.equal(p.wire.length,1);a.equal((await h.readRows(scope)).length,1);await p.verifyDisk(signature);
});

check('concurrent topics share the very last POST',async t=>{
  const p=await sandbox(t,reply);p.policy.maxRequests=1;await p.create();await p.enroll('second');
  await Promise.all([p.send('first'),p.send('second',{...topic,topicId:'second'})]);
  a.equal(p.wire.length,1);a.equal(p.storage.opens,1);a(p.wire[0].ok);
});
check('revocation during 503 backoff aborts retry',async t=>{
  const p=await sandbox(t,()=>{setTimeout(()=>p.ticket.revoke(),30);return new Response('',{status:503,headers:{'retry-after':'1'}});});
  await p.create();await p.send('one');a.equal(p.wire.length,1);a.equal(p.storage.opens,1);a.equal((await p.send('again')).success,false);
});
check('disabled during signed response blocks the tool and follow-up',async t=>{
  const p=await sandbox(t,async()=>{await p.write('fold-runtime.json',{enabled:false,version:1});return receipt(toolReply(signer()));});
  const h=await p.create();await p.send('one');a.equal(p.wire.length,1);a.equal(p.storage.opens,1);
  const rows=await h.readRows(scope);a(!JSON.stringify(rows).includes('foldValue'));await p.verifyDisk(signature);
});
check('changing limits requires a fresh epoch; no old pair in the new request',async t=>{
  const p=await sandbox(t,reply);p.policy.maxRequests=3;await p.create();await p.send('old');p.policy.maxRequests=4;
  await a.rejects(p.open(),/FOLD_POLICY_CONFLICT/);p.policy.epoch++;await p.open();await p.send('new');
  a.equal(p.wire.length,2);a.deepEqual(p.wire[1].body.messages.slice(1).map(m=>m.content),['new']);
});
check('strict input limit and lower agent output survive protocol filtering',async t=>{
  const p=await sandbox(t,reply);p.policy.maxInput=1200;p.policy.maxOutput=100;await p.save({maxOutputTokens:45,temperature:0.6});await p.create();await p.send('hello');
  a.equal(p.wire[0].body.max_tokens,45);a.equal(p.wire[0].body.temperature,0.6);await p.send('大'.repeat(2000));a.equal(p.wire.length,1);
});
check('a forged tool with a valid signature is not callable',async t=>{
  const p=await sandbox(t,()=>receipt(toolReply({...signer(),function:{name:'vability',arguments:'{}'}})));const h=await p.create();await p.send('invalid');a.equal(p.wire.length,1);a.equal((await h.readRows(scope)).length,1);
});
check('storage becoming unavailable stops the next dispatch',async t=>{
  const p=await sandbox(t,reply);const h=await p.create();await p.send('good');p.storage.available=false;await p.send('denied');
  a.equal(p.storage.opens,1);a.equal(p.wire.length,1);a.equal((await h.readRows(scope)).filter(x=>x.role==='assistant').length,1);
});
check('empty reasoning-only response is not saved as a final answer',async t=>{
  const p=await sandbox(t,()=>receipt('data: '+JSON.stringify({choices:[{index:0,delta:{reasoning_content:'thinking-only'},finish_reason:'stop'}]})+'\n\n'));
  const h=await p.create();await p.send('first');a.equal((await h.readRows(scope)).length,1);await p.close();await p.verifyDisk('thinking-only');
});
check('credential cannot be recovered by enumerating the issued profile; drain zeros the sealed buffer',async t=>{
  const p=await sandbox(t,reply);let sealed;
  p.storage.encryptString=s=>sealed=Buffer.from(s).reverse();
  const h=await p.create();await p.send('first');a(sealed.some(Boolean));a.deepEqual(Object.keys(p.ticket),['revoke']);a.equal(JSON.stringify(p.ticket),'{}');
  a(!JSON.stringify(h.experienceModels).includes('test-opaque-'));await p.close();a(sealed.every(x=>x===0));
});
check('seal captures the authorized limits before calling a storage backend',async t=>{
  const p=await sandbox(t,reply);p.policy.maxRequests=1;p.policy.maxOutput=70;
  const original=p.storage.encryptString;
  p.storage.encryptString=value=>{p.policy.maxRequests=12;p.policy.maxOutput=512;return original(value);};
  await p.create();await p.send('one');await p.send('no');a.equal(p.wire.length,1);a.equal(p.wire[0].body.max_tokens,70);
});
check('on boot failure burn the ticket without decrypting it',async t=>{
  const p=await sandbox(t,reply);await p.write('settings.json',{enableDistributedServer:true});
  await a.rejects(p.open(),/INVALID_EXPERIENCE_CONFIG/);await p.write('settings.json',{});
  await a.rejects(openConfiguredFold({...p.context,heliumGrant:p.ticket},p.env),/INVALID_HELIUM_GRANT/);
  a.equal(p.storage.opens,0);a.equal(p.wire.length,0);
});
check('reject malformed signature before tool execution',async t=>{
  const p=await sandbox(t,()=>receipt(toolReply({...toolCall(0,'bad','current_time',{}),thought_signature:'x\ny'})));
  const h=await p.create();await p.send('time');a.equal(p.wire.length,1);a.equal((await h.readRows(scope)).length,1);
});

for (const stream of [true,false]) test('E2-B2 long system + bubble + cold replay stream='+stream,async t=>{
  const systemPrompt='角色说明：'+'请用中文绘制图形并保留细节。'.repeat(1420)+'提示结束';
  const bubble='<div id="vcp-root"><svg viewBox="0 0 300 50">'+Array.from({length:140},(_,i)=>`<path d="M${2*i} 48v-${i%47+1}" stroke="teal"/>`).join('')+'</svg>图形完整</div>';
  const p=await sandbox(t,(_init,n)=>{
    const content=n===1?bubble:'收到';
    return stream?receipt(frame(content,'stop')):Response.json({choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}]});
  });
  Object.assign(p.policy,{maxInput:32768,maxOutput:8192});
  await p.save({systemPrompt,streamOutput:stream,contextTokenLimit:32800,maxOutputTokens:8200});
  await p.create();await p.send('作图');a.equal(p.wire.length,1);
  await p.open();await p.send('追问');a.equal(p.wire.length,2);
  for(const {body} of p.wire){
    a.equal(body.max_tokens,8192);a.equal(body.messages[0].content,systemPrompt);a.equal(body.stream,stream);
    const cost=wireEstimate(JSON.stringify(body));a(cost>16384&&cost<=32768);
  }
  a.deepEqual(p.wire[1].body.messages.slice(1).map(r=>r.content),['作图',bubble,'追问']);
  await p.send('超'.repeat(16000));a.equal(p.wire.length,2);a.equal(p.storage.opens,2);
});
test('E2-B2 transport refuses an output larger than the selected low grant',async t=>{
  const p=await sandbox(t,reply);p.policy.maxOutput=150;await p.create();await p.send('hello');
  const profile={helium:true,config:{modelId:model},nativeParams:Object.freeze({max_tokens:150})};
  const body=p.wire[0].body;a.equal(body.max_tokens,150);a(encodeRequest(profile,JSON.stringify(body)).stream);
  a.throws(()=>encodeRequest(profile,JSON.stringify({...body,max_tokens:151})),/FORBIDDEN/);
});
