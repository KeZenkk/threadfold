// Explicit local integration. Offline synthetic model; real index subprocess and private pipe.
import test from 'node:test';
import a from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import daily from '../../native/daily-profile.cjs';
import {sealDailyGrant} from '../../native/helium-provider.mjs';
import {openConfiguredFold} from '../../native/deployment.mjs';
import {fakeStorage,endpoint} from '../fixtures/helium.mjs';
import {done,frame} from '../fixtures/topic-loop.mjs';
import {ChatDataServiceFacade,ChatDataServiceLifecycle} from '../../../services/chatDataService/index.js';
const logger={info(){},warn(){},error(){}};
async function setup(t){
  const base=await fs.mkdtemp(path.join(tmpdir(),'daily-index-'));
  const env={LOCALAPPDATA:base},root=daily.initialize(env),record=daily.inspect(root,env),id=record.id;
  env.VCPCHAT_APP_DATA_DIR=root;
  const topic={ownerType:'agent',ownerId:id,topicId:'default'};
  const wc={mainFrame:{url:pathToFileURL(path.join(root,'main.html')).href},getURL:()=>wc.mainFrame.url,isDestroyed:()=>false};
  const ticket=sealDailyGrant(record,Buffer.from('synthetic-'+randomUUID()),fakeStorage());
  const f=globalThis.fetch;let posts=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(String(url)===endpoint){posts++;return new Response(frame('answer-'+posts,'stop')+done,{headers:{'content-type':'text/event-stream'}})}
    a.equal(new URL(url).hostname,'127.0.0.1');return f(url,init);
  });
  await fs.mkdir(path.join(root,'Agents'));
  const h=await openConfiguredFold({root,app:{getAppPath:()=>root},getWindow:()=>({webContents:wc}),heliumGrant:ticket},env);
  let svc;
  t.after(async()=>{await svc?.stop();await h.drain();ticket.revoke();await fs.rm(base,{recursive:true,maxRetries:5});});
  a.equal(h.dailyOnly,true);
  await daily.restore(record,h,{writeAgentConfig:(key,data)=>fs.writeFile(path.join(root,'Agents',key,'config.json'),JSON.stringify(data),{flag:'wx'})});
  const send=async content=>{
    const result=await h.route({sender:wc,senderFrame:wc.mainFrame},'submit',{topic,trigger:'reply',message:{role:'user',content,name:'Test',timestamp:Date.now(),id:'msg_'+randomUUID(),attachments:[]}},()=>a.fail('legacy'));
    a(result.success);await t.waitFor(()=>a(!h.active),{timeout:6000,interval:10});
  };
  const start=async options=>{
    svc=new ChatDataServiceFacade({appDataPath:root,foldHost:h,logger,restartBaseMs:250,...options});
    return svc.start();
  };
  async function ledger(){
    const files=(await fs.readdir(root,{recursive:true})).filter(f=>path.basename(f)==='history.json');
    a.equal(files.length,1);a.equal(files[0].split(path.sep)[0],'fold-routes');return fs.readFile(path.join(root,files[0]));
  }
  return {topic,start,send,ledger,root,get svc(){return svc},get posts(){return posts}};
}
test('daily: actual index reads only, no chat API, no writes or second ledger',async t=>{
  const p=await setup(t);await p.send('seaflower');const before=await p.ledger();const c=await p.start();a(c?.foldCommittedV1);
  const lc=p.svc.lifecycle;a.equal(lc.handshake.viewToken,'');a.equal(lc.handshake.topicArchiveV1,false);
  a.equal((await c.searchMessages({...p.topic,query:'seaflower'})).hits.length,1);
  for(const route of ['chat/submit','chat/history','chat/host','chat/runtime','chat/view','ingest/history-path','reconcile']){
    const result=await fetch(c.baseUrl+'/v1/'+route,{method:'POST',headers:{Authorization:'Bearer '+c.authToken,'Content-Type':'application/json'},body:'{}'});
    a.equal(result.status,404,route);await result.text();
  }
  const exit=once(lc.process,'exit');await p.svc.stop();a.deepEqual(await exit,[0,null]);
  a.deepEqual(await p.ledger(),before);a.equal(p.posts,1);
  await a.rejects(fs.stat(path.join(p.root,'databases','chat_core')),{code:'ENOENT'});
});
test('daily: parent pipe loss ends the index, reconnect rebuilds committed view without repeat submission',async t=>{
  const p=await setup(t);const c=await p.start();a(c?.foldCommittedV1);const lc=p.svc.lifecycle;
  const old=lc.process,exited=once(old,'exit',{signal:AbortSignal.timeout(5000)}),ready=once(lc,'ready',{signal:AbortSignal.timeout(12000)});
  old.stdin.end();a.deepEqual(await exited,[0,null]);await p.send('lighthouse');await ready;
  a(lc.isReady);a.notEqual(lc.process,old);a(lc.client.foldCommittedV1);
  a.equal((await lc.client.searchMessages({...p.topic,query:'lighthouse'})).hits.length,1);a.equal(p.posts,1);await p.ledger();
});
test('daily: bundled legacy or dual-role service never gets a chat fallback',async t=>{
  const p=await setup(t);const binaryPath=new ChatDataServiceLifecycle().binaryPath;
  a.notEqual(binaryPath,new ChatDataServiceLifecycle({indexOnly:true}).binaryPath);
  const c=await p.start({binaryPath});
  if(c){a(c.foldCommittedV1);a.deepEqual(p.svc.lifecycle.handshake.capabilities,['fold.index-only']);}
  else {a.equal(p.svc.state.status,'blocked');a.equal(p.svc.state.code,'FOLD_INDEX_INCOMPATIBLE');}
  await p.send('localonly');a.equal(p.posts,1);await p.ledger();
});
test('daily: refusing to start the same index binary in legacy role against a daily catalog',async t=>{
  const p=await setup(t);const binaryPath=new ChatDataServiceLifecycle({indexOnly:true}).binaryPath;
  // Probe below the facade: the daily host can no longer select this role.
  const legacy=new ChatDataServiceLifecycle({appDataPath:p.root,binaryPath,logger,restartBaseMs:60000,
    historySource:{committedBatches(){a.fail('must refuse before querying history')}}});
  try {await a.rejects(legacy.start(),{code:'EARLY_EXIT'})}finally{await legacy.stop()}
  a.equal(p.posts,0);await a.rejects(fs.stat(path.join(p.root,'databases','chat_core')),{code:'ENOENT'});
});
