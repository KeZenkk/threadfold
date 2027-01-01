import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import trajectory from '../../modelTrajectory.js';
import {openPilotPort} from '../native/session-port.mjs';
import {openHistory} from '../runtime/history.mjs';
import {installPilotFinish} from '../native/finish.mjs';
import {topic} from '../native/owner.mjs';
import {loopback,frame,done,toolReply,toolCall} from './fixtures/topic-loop.mjs';
import {createChatCoreFinishEffects,CORE_REPLY_EVENT} from '../../renderer/chatCoreFinishEffects.js';
const check=(name,f)=>test('S7 '+name,{timeout:9500},f);
const until=(t,f)=>t.waitFor(f,{interval:10,timeout:3000});
const question=n=>({topic,trigger:'reply',message:{id:'msg_end_'+n,name:'U',role:'user',content:'prompt-'+n,attachments:[],timestamp:n}});
async function setup(t,{titleEnabled=true,respond,failSave,epoch=1,sampleTools=false}={}) {
  const root=await fs.mkdtemp(join(tmpdir(),'pjomr-end-'));
  const {requests,profile}=await loopback(t,(res,n)=>respond ? respond(res,n) : res.end(frame(n===3?'标题：海边测试。':'answer-'+n,'stop')+done));
  const serviceId=randomUUID();
  const manager={config:{name:'A',topics:[{id:topic.topicId,name:'未命名话题'}]},
    async readAgentConfig(){return manager.config;},async runAgentOperation(_,job){await manager.beforeSave?.();return job();},
    getAgentPaths(){return {configPath:root};},async writeAgentConfig(_,c){manager.config=c;},
    async updateAgentConfig(_,change){manager.config=change(manager.config);}};
  const events=[],push=[],recorder=trajectory.createModelTrajectoryRecorder({rootDir:join(root,'traj')});
  let p,engine,viewed=topic;
  async function open(gen=epoch){
    if(p&&!p.closed)assert(await p.drain());
    p=await openPilotPort(join(root,'session'),Number(new URL(profile('s7').config.baseUrl).port),{
      sampleTools,continuity:{enabled:true,epoch:gen,serviceId},historyFactory:dir=>openHistory(dir,{...fs,rename:async(a,b)=>{
        if(failSave?.(await fs.readFile(a,'utf8')))throw Object.assign(Error('full'),{code:'ENOSPC'});
        return fs.rename(a,b);
      }})});
    engine=await installPilotFinish({host:p,dataRoot:root,agentConfigManager:manager,recorder,viewing:()=>viewed,
      send:(channel,row)=>push.push([channel,row.id,row.phase,row.pressure,row.message,row.foldCount]),titleEnabled,observe:x=>events.push(x)});
  }
  await open();t.after(async()=>{if(!p.closed)await p.drain();await fs.rm(root,{recursive:true,force:true,maxRetries:4})});
  const idle=async()=>{await until(t,()=>assert(!p.active));await engine.idle();};
  const send=async n=>{const a=await p.command('submit',question(n));assert(a.success);await idle();};
  return {open,send,idle,manager,requests,events,push,root,get p(){return p;},get engine(){return engine;},
    background:()=>{viewed={...topic,topicId:'a-one'};},get item(){return manager.config.topics[0];},
    count:type=>events.filter(e=>e.type===type).length, records:async()=> (await recorder.list('SequenceAgentA__a-two')).records};
}
check('two pairs, one title, one background notice; duplicate submit, event and cold open are inert',async t=>{
  const f=await setup(t);await f.send(1);assert.equal(f.count('finished'),1);assert.equal(f.count('notice'),0);assert(!f.item.unread);
  f.background();await f.send(2);assert.equal(f.count('notice'),1);assert.equal(f.count('unread'),1);
  assert.equal(f.item.unreadSource,'auto');assert.equal(f.item.name,'海边测试');assert.equal(f.requests.length,3);
  const ask=f.requests[2];assert(!ask.tools?.length);assert.equal(ask.messages.length,2);
  for(const text of ['prompt-1','answer-1','prompt-2','answer-2'])assert(ask.messages[1].content.includes(text));
  const id=f.p.readRows().at(-1).id;assert.equal(f.push[1][1],id);
  f.engine.accept({type:'settled',runId:id,status:'completed'});await f.send(2);await f.open();
  assert.equal(f.requests.length,3);assert.equal(f.count('title'),1);assert.equal(f.count('notice'),1);
  assert.equal(f.push.length,2);assert(f.push.every(([k])=>k==='chat-core:finished'));
  const rows=await f.records();assert.equal(rows.length,2);assert(rows.every(x=>x.status==='completed'));
  assert.doesNotMatch(JSON.stringify(rows),/prompt-|answer-|synthetic-only|reasoning_content/);
});
check('two Pi hops → one trajectory, one refresh, one notice; last usage is not aggregate usage',async t=>{
  const f=await setup(t,{sampleTools:true,respond:(res,i)=>{
    const usage={prompt_tokens:100*i,completion_tokens:i,prompt_tokens_details:{cached_tokens:5*i}};
    const first=toolReply(toolCall(0,'ID_TEST','fold_sample',{key:'blue'}));
    res.end((i===1?first.replace('data: {','data: {"usage":'+JSON.stringify(usage)+','):frame('S7-final','stop',usage))+done);
  }});
  f.background();await f.send(1);assert.equal(f.p.sampleReads,1);assert.equal(f.requests.length,2);
  assert.equal(f.push.length,1);assert.equal(f.count('notice'),1);assert.equal(f.push[0][4],undefined);
  assert.equal(f.push[0][3].usage.inputTokens,200);
  const rows=await f.records();assert.equal(rows.length,1);assert.equal(rows[0].response.usage.inputTokens,300);
  assert.equal(rows[0].response.usage.outputTokens,3);assert.equal(rows[0].response.usage.cachedInputTokens,15);
  assert.deepEqual(rows[0].model.params.hops,[{input:100,output:1,cached:5},{input:200,output:2,cached:10}]);
  assert.doesNotMatch(JSON.stringify(rows),/prompt-|S7-final|ID_TEST|S6_BLUE_41|fold_sample/);
});
check('interrupted ledger recovery does not send a new title or notice',async t=>{
  const f=await setup(t,{titleEnabled:false});await f.send(1);const id=f.push[0][1];await f.p.drain();
  await fs.writeFile(join(f.root,'fold-s12','effects.json'),JSON.stringify({done:[],open:{[id]:{topic,at:Date.now(),phase:'completed'}}}));
  f.background();await f.open();await f.engine.idle();assert.equal(f.requests.length,1);
  assert.equal(f.count('notice'),0);assert.equal(f.count('unread'),0);assert.equal((await f.records()).length,1);
});
for(const early of [true,false])check('one renderer terminal when global arrives '+(early?'before':'after')+' live end',async()=>{
  const target=new EventTarget(),events=[];let finish;
  target.addEventListener(CORE_REPLY_EVENT,e=>events.push(e.detail.type));
  const c=createChatCoreFinishEffects({target,api:{onChatCoreFinished:cb=>{finish=cb;}},repository:{},getSelectedItem:()=>null,
    getTopicId:()=>null,getTopicList:()=>null,getPressure:()=>null});
  const fire=()=>finish({fold:true,id:'r',topic,phase:'completed'});
  c.onLive({type:'start',messageId:'r'});if(early)fire();c.onLive({type:'end',messageId:'r'});if(!early)fire();
  assert.deepEqual(events,['start','end']);c.dispose();
});
check('manual name and manual unread survive completion',async t=>{
  const f=await setup(t);Object.assign(f.item,{name:'手工名',unread:true,unreadSource:'manual'});
  f.background();await f.send(1);await f.send(2);assert.equal(f.item.unreadSource,'manual');assert.equal(f.item.name,'手工名');
  assert.equal(f.count('unread'),0);assert.equal(f.requests.length,2);
});
check('no separate title grant means no extra call',async t=>{
  const f=await setup(t,{titleEnabled:false});await f.send(1);await f.send(2);assert.equal(f.requests.length,2);assert.equal(f.count('title'),0);
});
check('new epoch does not leak the older pair into a title',async t=>{
  const f=await setup(t);await f.send(1);await f.open(2);await f.send(2);assert.equal(f.requests.length,2);
  await f.send(3);assert.equal(f.requests.length,4);assert.doesNotMatch(JSON.stringify(f.requests[3]),/prompt-1|answer-1/);
});
for(const op of ['rename','edit','revoke'])check('late title rejected across save lock: '+op,async t=>{
  const f=await setup(t);await f.send(1);let ran=false;
  f.manager.beforeSave=async()=>{ran=true;
    if(op==='rename')f.item.name='人工命名';
    if(op==='revoke')await f.p.revokeContinuity();
    if(op==='edit'){const before=f.p.readRows(),next=structuredClone(before);next[1].content='edit';await f.p.replaceRows(before,next);}
  };
  await f.send(2);assert(ran);assert.equal(f.count('title'),0);assert.equal(f.item.name,op==='rename'?'人工命名':'未命名话题');
});
check('failure, stop, retract: no title, no unread, only failed run notifies',async t=>{
  const f=await setup(t,{respond:(res,n)=>n===1?res.end(frame('','stop')+done):res.write(frame('part',null))});
  f.background();await f.send(1);
  for(const i of [2,3]){assert((await f.p.command('submit',question(i))).success);await until(t,()=>assert.equal(f.requests.length,i));
    assert((await f.p.command('stop',{topic,reply:f.p.active,retractWithinMs:i===2?0:3000})).success);await f.idle();}
  assert.deepEqual(f.push.map(x=>x[2]),['failed','cancelled','retracted']);assert.equal(f.count('notice'),1);assert(!f.item.unread);
  assert.deepEqual((await f.records()).map(x=>x.status),['error','aborted','aborted']);
});
check('unsaved is never finished; retry issues only one notification and no POST',async t=>{
  let fault=true;const f=await setup(t,{failSave:raw=>fault&&raw.includes('"completed"')});f.background();
  assert((await f.p.command('submit',question(1))).success);
  await until(t,()=>assert.equal(f.p.readRows().length,1));
  await until(t,()=>{assert(f.requests.length);assert(f.p.active);});
  const k=f.p.subscribe();let ack=0;while(!(await f.p.pull(k,ack++)).unsaved)assert(ack<15);
  assert(!f.events.length);fault=false;assert(await f.p.retrySave(f.p.active));await f.idle();
  assert.equal(f.requests.length,1);assert.equal(f.count('finished'),1);assert.equal(f.count('notice'),1);
});

test('S11-B closing cancellation delivers saved count without reopening the router, ordinary finish still reads', {timeout:8000},async t=>{
  const f=await setup(t,{respond:(res,n)=>n===1?res.end(frame('one','stop')+done):res.write(frame('hold',null))});
  await f.send(1);assert.equal(f.push[0][5],undefined);
  assert((await f.p.command('submit',question(2))).success);await until(t,()=>assert.equal(f.requests.length,2));
  assert(await f.p.drain());const [,id,phase,,,foldCount]=f.push.at(-1);assert.equal(phase,'cancelled');assert.equal(foldCount,3);
  let finish,reads=0;const counts=[];
  const c=createChatCoreFinishEffects({target:new EventTarget(),api:{onChatCoreFinished:cb=>{finish=cb;}},
    repository:{async getHistory(){reads++;return [1,2];}},getSelectedItem:()=>({type:'agent',id:topic.ownerId}),
    getTopicId:()=>topic.topicId,getPressure:()=>null,getTopicList:()=>({noteTopicActivity(){},updateTopicMessageCount(_,n){counts.push(n);}})});
  try {
    finish({fold:true,id,phase,topic,foldCount});await until(t,()=>assert.equal(counts.length,1));
    assert.equal(reads,0);assert.deepEqual(counts,[3]);
    finish({fold:true,id:'ordinary',phase:'completed',topic});await until(t,()=>assert.equal(counts.length,2));
    assert.equal(reads,1);assert.deepEqual(counts,[3,2]);
  } finally {c.dispose();}
});
