import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openRouter} from '../native/router.mjs';
import {lease,topic} from '../native/owner.mjs';
import {openPilotPort} from '../native/session-port.mjs';
import {openHistory} from '../runtime/history.mjs';
import {loopback,frame,done} from './fixtures/topic-loop.mjs';
import queue from '../../services/historyMutationQueue.js';
import library from '../../services/topicLibraryQuery.js';
import refs from '../../services/attachmentReferenceIndex.js';
const spec=(name,f)=>test('S12-A '+name,{timeout:15000},f);
const scope={itemId:topic.ownerId,itemType:'agent',topicId:topic.topicId};
const wc={mainFrame:{url:'file:///test/main.html'},isDestroyed:()=>false,getURL:()=>wc.mainFrame.url};
const event={sender:wc,senderFrame:wc.mainFrame};
const question=(n=1)=>({topic,trigger:'reply',message:{name:'U',content:'Q'+n,attachments:[],role:'user',id:'msg_'+n,timestamp:n*1000}});
const wait=(t,fn)=>t.waitFor(fn,{timeout:5500,interval:10});
const cleanup=root=>fs.rm(root,{recursive:true,force:true,maxRetries:6});
async function temp(t){const root=await fs.mkdtemp(join(tmpdir(),'pjomr-s12a-'));if(t)t.after(()=>cleanup(root));return root;}
async function setup(t,hold=false){
  const base=await temp(),root=join(base,'fold-routes'),userDataDir=join(base,'UserData');
  const agentDir=join(base,'Agents'),groupDir=join(base,'AgentGroups');
  await fs.mkdir(join(agentDir,topic.ownerId),{recursive:true});
  await fs.writeFile(join(agentDir,topic.ownerId,'config.json'),JSON.stringify({topics:[{id:topic.topicId,name:'one'}]}));
  let held,h,catalog=false,q;const events=[];
  const {requests,profile}=await loopback(t,(res,n)=>{if(hold&&n===2){held=res;res.write(frame('part',null));return;}res.end(frame('A'+n,'stop')+done)});
  const opts={root,port:Number(new URL(profile('s').config.baseUrl).port),initial:async()=>[],getWindow:()=>({webContents:wc}),url:wc.getURL(),verifyCreation:async()=>catalog};
  async function close(){if(q)await q.dispose();if(h)assert(await h.drain());h=null;refs.closeAllIndexStores();}
  async function open(){await close();h=await openRouter(opts);q=new queue.HistoryMutationQueue({foldHost:h,userDataDir,onActivity:event=>events.push(event)});refs.bindFold(userDataDir,h);return h;}
  t.after(close);t.after(()=>cleanup(base));await open();
  async function reserve(){await h.reserveCreation(scope.itemId,scope.topicId,123);}
  async function create(){await reserve();catalog=true;await h.enroll(scope.itemId,scope.topicId);}
  const route=(cmd,body)=>h.route(event,cmd,body,()=>assert.fail('legacy'));
  const send=async n=>{assert((await route('submit',question(n))).success);await wait(t,()=>assert(!h.active))};
  return {base,root,userDataDir,opts,events,requests,route,send,open,close,create,reserve,get h(){return h},get q(){return q},get held(){return held},confirm:()=>{catalog=true},library:()=>library.createTopicLibraryQuery({agentDir,groupDir,historyQueue:q})};
}
spec('cold activity, library content and preview do not create sessions or touch legacy paths',async t=>{
  const x=await setup(t);await x.create();assert.deepEqual(await x.q.inspectFold(scope),[]);assert.equal(x.h.size,0);
  await x.send(1);await x.send(2);assert.equal(x.events.at(-1).time,2000);
  const disk=x.q.getHistoryPath(scope.itemId,scope.topicId);await assert.rejects(fs.stat(disk),{code:'ENOENT'});
  await x.open();assert.deepEqual(await x.q.getActivityTimes(scope.itemId,[scope.topicId]),[[scope.topicId,2000]]);
  const lib=x.library();assert.deepEqual(await lib.select({...scope,search:'a2',historySearch:true}),[scope.topicId]);
  const p=await lib.preview(scope);assert.equal(p.status,'preview');assert.deepEqual(p.rows.map(r=>r.text),['Q1','A1','Q2','A2']);
  assert.equal(x.h.size,0);assert.equal(x.requests.length,2);assert.deepEqual(await x.q.inspectFold(scope),await x.h.readRows(scope));
});
spec('old placeholder cannot shadow edits, deletion or missing bound history',async t=>{
  const x=await setup(t);await x.create();await x.send(1);const file=x.q.getHistoryPath(scope.itemId,scope.topicId);
  await fs.mkdir(join(file,'..'),{recursive:true});await fs.writeFile(file,'[{"role":"user","timestamp":99,"content":"decoy"}]');
  const rows=await x.h.readRows(scope);await x.h.replaceRows(rows,[],scope);
  assert.deepEqual(await x.q.getActivityTimes(scope.itemId,[scope.topicId]),[[scope.topicId,0]]);assert.equal(x.events.at(-1).time,0);
  assert.deepEqual(await x.library().select({...scope,search:'decoy',historySearch:true}),[]);
  await x.open();const f=(await fs.readdir(x.root,{recursive:true})).find(v=>v.endsWith('history.json'));await fs.rename(join(x.root,f),join(x.root,'hold'));
  await assert.rejects(x.q.inspectFold(scope));assert.equal((await x.library().preview(scope)).status,'read-error');assert.equal(x.h.size,0);
});
spec('committed answer remains searchable throughout provisional regeneration',async t=>{
  const x=await setup(t,true);await x.create();await x.send(1);const old=await x.q.inspectFold(scope);
  assert((await x.route('submit',{topic,trigger:'reply',immediate:true,removeFrom:old[1].id})).success);await wait(t,()=>assert(x.held));
  assert.deepEqual(await x.q.inspectFold(scope),old);x.held.end(frame('2','stop')+done);await wait(t,()=>assert(!x.h.active));assert.equal((await x.q.inspectFold(scope))[1].content,'part2');
});
spec('crash after reservation but before config discards intent without inferring legacy',async t=>{
  const x=await setup(t);await x.reserve();assert.equal(x.h.classify(topic),'denied');await x.open();assert.equal(x.h.classify(topic),'denied');await x.create();assert.equal(x.h.classify(topic),'pilot');
});
spec('config published before routing commit reconciles once without any auto-open',async t=>{
  const x=await setup(t);await x.reserve();x.confirm();await x.open();assert.equal(x.h.classify(topic),'pilot');await x.open();assert.equal(x.h.size,0);assert.equal(x.requests.length,0);await x.send(1);assert.equal(x.requests.length,1);
});
spec('contradictory creation metadata blocks route, no guessed ownership',async t=>{
  const x=await setup(t);await x.reserve();await x.close();await assert.rejects(openRouter({...x.opts,verifyCreation:async()=>{throw Error('CREATION_CONFLICT')}}),/CREATION_CONFLICT/);x.confirm();await x.open();assert.equal(x.h.classify(topic),'pilot');
});
spec('exclusive live lock, invalid lock and tampered release fail closed',async t=>{
  const root=await temp(t),file=join(root,'pilot.lock'),release=await lease(root);await assert.rejects(lease(root),{code:'EEXIST'});
  await fs.writeFile(file,'{}');await assert.rejects(release(),/LOCK_CHANGED/);await assert.rejects(lease(root),/INVALID_LOCK/);assert.equal(await fs.readFile(file,'utf8'),'{}');
});
spec('actual exited child leaves lease, concurrent recovery has a single winner',async t=>{
  const root=await temp(t),mod=new URL('../native/owner.mjs',import.meta.url).href;
  execFileSync(process.execPath,['--input-type=module','-e',`import {lease} from '${mod}';await lease(process.argv[1]);process.exit(0)`,root],{windowsHide:true,timeout:6000});
  const results=await Promise.allSettled([lease(root),lease(root),lease(root)]);const winners=results.filter(x=>x.status==='fulfilled');assert.equal(winners.length,1,results.map(r=>r.reason?.message).join(','));await assert.rejects(lease(root),{code:'EEXIST'});await winners[0].value();
});
async function fault(t,op){
  const root=await temp();let fail=true,p;
  const {requests,profile}=await loopback(t,(res,n)=>res.end(frame('A'+n,'stop')+done));
  const open=async()=>{if(p)assert(await p.drain());p=await openPilotPort(root,Number(new URL(profile('s').config.baseUrl).port),{historyFactory:async dir=>{const h=await openHistory(dir);return new Proxy(h,{get:(o,k)=>k!==op?o[k]:async(...args)=>{if(fail)throw Object.assign(Error('full'),{code:'ENOSPC'});return h[k](...args)}})}});return p;};
  t.after(async()=>{if(p&&!p.closed)assert(await p.drain())});t.after(()=>cleanup(root));return {root,p:await open(),open,requests,fix:()=>{fail=false}};
}
spec('begin failed after reserving; reboot tombstones original, no silent resend',async t=>{
  const x=await fault(t,'begin');assert.equal((await x.p.command('submit',question())).code,'FULL');x.fix();const p=await x.open();
  assert.equal((await p.command('submit',question())).code,'NOT_ADMITTED');assert.equal(x.requests.length,0);assert.deepEqual(p.readRows(),[]);
  assert((await p.command('submit',question(2))).success);await wait(t,()=>assert(!p.active));assert.equal(x.requests.length,1);
});
spec('retry only commits for current subscription and run, repeated failures retain the answer',async t=>{
  const x=await fault(t,'finish'),p=x.p;await p.command('submit',question());await wait(t,()=>assert(p.unsaved));assert.equal(await p.drain(),false);
  const stale=p.subscribe(),cursor=p.subscribe(),runId=p.active;
  const save=(c=cursor,id=runId)=>p.command('fold-retry-save',{topic,runId:id,cursor:c});
  assert.equal((await p.pull(cursor,0)).saveRunId,runId);assert.equal((await save(stale)).code,'STALE_VIEW');assert.equal((await save(cursor,'bogus')).code,'STALE_VIEW');assert.equal((await save()).code,'NOT_SAVED');x.fix();
  assert.deepEqual((await Promise.all([save(),save()])).map(r=>r.success),[true,false]);assert.equal(x.requests.length,1);assert.equal((await x.open()).readRows()[1].content,'A1');
});

spec('a group spelling cannot write a second history at a pilot physical path',async t=>{
  const x=await setup(t);await x.create();
  const foreign={...scope,itemType:'group',itemId:scope.itemId.toLowerCase(),topicId:scope.topicId.toUpperCase()};
  await assert.rejects(x.q.write(foreign,[]),/FOLD_OWNED|SCOPE_COLLISION/);
  await assert.rejects(x.q.write(scope,[]),/FOLD_OWNED/);
  await assert.rejects(fs.stat(x.q.getHistoryPath(foreign.itemId,foreign.topicId)),{code:'ENOENT'});
});
spec('interrupted process leaves session lock + admitted pending turn: cold read cannot finish it, open interrupts once',async t=>{
  const x=await setup(t);await x.create();await x.h.readRows(scope);await x.close();
  const name=(await fs.readdir(x.root)).find(n=>n.startsWith('scope-')),dir=join(x.root,name);
  const mod=p=>new URL('../'+p+'.mjs',import.meta.url).href;
  execFileSync(process.execPath,['--input-type=module','-e',`
    import {lease,openPilotOwner} from '${mod('native/owner')}';
    import {openHistory} from '${mod('runtime/history')}';
    import {openRegistry} from '${mod('runtime/registry')}';
    import {join} from 'node:path';
    const dir=process.argv[1];await lease(dir);
    const owner=await openPilotOwner(dir,await openRegistry(dir));
    const h=await openHistory(join(dir,'topic-'+owner.agentId+'-'+owner.topicId));
    const {item}=await owner.reserveIntent(${JSON.stringify(question())},h.read(),h.mailbox(),h.admission);
    await h.begin({requestId:item.requestId,user:'Q1',revision:h.revision},crypto.randomUUID());
    process.exit(0);`,dir],{windowsHide:true,timeout:7000});
  const file=join(dir,(await fs.readdir(dir,{recursive:true})).find(n=>n.endsWith('history.json')));
  const state=async()=>JSON.parse(await fs.readFile(file,'utf8')).turns[0].status;
  await x.open();assert.equal((await x.q.inspectFold(scope))[0].content,'Q1');assert.equal(await state(),'pending');
  await x.h.readRows(scope);assert.equal(await state(),'interrupted');assert.equal((await x.route('submit',question())).replayed,true);
  assert.equal(x.requests.length,0);await x.open();assert.equal((await x.h.readRows(scope)).length,1);assert.equal(x.requests.length,0);
});
spec('admission marker inconsistent with staged receipt must not relabel a committed turn as lost',async t=>{
  const x=await fault(t,'begin');x.fix();assert((await x.p.command('submit',question())).success);await wait(t,()=>assert(!x.p.active));await x.p.drain();
  const folder=(await fs.readdir(x.root)).find(n=>n.startsWith('topic-')),path=join(x.root,folder,'history.json');
  const doc=JSON.parse(await fs.readFile(path,'utf8'));delete doc.admission;await fs.writeFile(path,JSON.stringify(doc));
  const file=join(x.root,'pilot.json'),raw=await fs.readFile(file,'utf8');
  await assert.rejects(openPilotPort(x.root,4321),/ADMISSION_CONFLICT/);assert.equal(await fs.readFile(file,'utf8'),raw);assert.equal(x.requests.length,1);
});
