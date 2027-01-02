import test from 'node:test';
import path from 'node:path';
import a from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {JSDOM} from 'jsdom';
import {setup} from './desktop-retry-fixture.mjs';
import {createModelKeyStore} from '../native/model-keys.mjs';
import {mountWaiting,mountRetryHistory} from '../../renderer/foldRetryStatus.js';
import {setTimeout as wait} from 'node:timers/promises';
const storage={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
const topic={ownerType:'agent',ownerId:'A1',topicId:'topic_river'};
function handlers(store,settings,conflict=false){
 const map={},ipcMain={handle:(k,fn)=>map[k]=fn,on:()=>{}},m={exports:{}};
 const file=new URL('../../ipc/settingsHandlers.js',import.meta.url);
 new Function('module','require',readFileSync(file,'utf8'))(m,x=>x==='electron'?{ipcMain}:x==='path'?path:{});
 m.exports.initialize({SETTINGS_FILE:'settings.json',USER_AVATAR_FILE:'avatar.png',AGENT_DIR:'Agents',getFoldKeyStore:()=>store,settingsManager:{readSettings:async()=>settings,updateSettings:async patch=>{
   if(conflict)return {success:false,status:'conflict'};
   if(patch.__vcpSettingsOps)for(const op of patch.__vcpSettingsOps)settings[op.path[0]]=op.value;else Object.assign(settings,patch);
   return {success:true,settings};}}});return x=>map['save-settings']({},x);
}
test('same account rename fixture: blank form, ops, full and patch never remove model/search; explicit forget only',async t=>{
 const f=await setup(t),store=createModelKeyStore(f.root,storage),settings={vcpServerUrl:f.origin,vcpApiKey:'',userName:'用户'};
 await store.saveToolKey('brave-search','search-key-123');const epoch=await store.readEpoch(),send=handlers(store,settings);
 const x={userName:'sample-name',vcpApiKey:'',vcpToolKey:''};
 for(const p of [x,{__vcpSettingsPatch:x},{__vcpSettingsOps:Object.keys(x).map(k=>({op:'set',path:[k],value:x[k]}))}]){
  const res=await send(p);a.equal(res.success,true);a.equal(settings.userName,'sample-name');a.equal(await store.loadForServerUrl(f.origin),'model-key-999');a.equal(await store.readEpoch(),epoch);a.equal(await store.loadToolKey(),'search-key-123');
 }
 a.equal((await f.send('hello')).at(-1).finishReason,'completed');
 await send({vcpApiKey:'new-key-123'});a.equal(await store.loadForServerUrl(f.origin),'new-key-123');
 const forget={vcpApiKey:'__FOLD_FORGET_KEY__:'+f.origin};
 await handlers(store,settings,true)(forget);a.equal(await store.loadForServerUrl(f.origin),'new-key-123');
 await send(forget);a.equal(await store.loadForServerUrl(f.origin),null);a.equal(await store.loadToolKey(),'search-key-123');
});
for(const manual of [true,false])test('real view retry with '+(manual?'one-shot ticket':'server delay'),{timeout:8000},async t=>{
 let n=0;const f=await setup(t,0,{handle(req,res){if(req.url!='/v1/responses'||++n!==1)return false;res.writeHead(429,manual?{}:{'Retry-After':'1'}).end('{}');return true;}});
 const {host,event}=f.window();const {pilot:cursor}=await host.view(event,undefined,0,topic);const start=Date.now();let ack=0,turn;
 const pending=f.send('test');
 while(!turn&&Date.now()-start<2500){const r=await host.view(event,cursor,ack,topic); if(r.frame){ack++;turn=r.frame.turns?.find(t=>t.retryWait)}}
 a.ok(turn);const {ticket}=turn.retryWait;a.equal(turn.retryWait.manual,manual);
 const cmd=(id=ticket)=>host.route(event,'fold-retry-now',{topic,cursor,runId:turn.id,ticket:id},()=>a.fail('legacy'));
 a.equal((await cmd(randomUUID())).success,false);a.equal((await cmd()).success,manual);a.equal((await cmd()).success,false);
 const row=(await pending).at(-1);a.equal(row.finishReason,'completed');a.equal(row.foldRetries.length,1);const entry=row.foldRetries[0];a.equal(entry.status,429);a.equal(entry.result,200);a.ok(manual?entry.waited<740:entry.waited>=990);
 a.ok(!JSON.stringify(row).includes(ticket));await f.reopen();const saved=(await f.window().host.readRows({itemId:'A1',topicId:'topic_river'})).at(-1);a.deepEqual(saved.foldRetries,row.foldRetries);
 const w=new JSDOM('<section></section>').window;const el=w.document.querySelector('section');mountRetryHistory(el,saved);mountRetryHistory(el,saved);a.equal(el.querySelectorAll('details').length,1);a.match(el.textContent,/已恢复.*429.*重试 1 次/);a.equal(el.querySelector('details').open,false);w.close();
});
test('countdown controls and failure details',async()=>{
 const w=new JSDOM('<section></section>').window;const el=w.document.querySelector('section'),calls=[];
 const ui=mountWaiting(el,{ticket:'x',wait:6000,until:Date.now()+6000,manual:true,attempt:4,status:429},async k=>{calls.push(k);return {success:true}});
 const [now,stop]=ui.querySelectorAll('button');now.click();now.click();stop.click();await wait(5);a.deepEqual(calls,['now','stop']);a.match(ui.textContent,/第 4 \/ 5 次/);ui.remove();
 mountRetryHistory(el,{finishReason:'failed',foldRetries:[{status:503,attempt:1,result:403,elapsed:2,ms:20,waited:700}]});a.equal(el.querySelector('details').open,true);a.match(el.textContent,/HTTP 403/);w.close();
});
import {createChatCoreClient} from '../../renderer/chatCoreClient.js';
test('Fold view -> retry button -> transport -> folded history',async t=>{
 const w=new JSDOM('<main/>').window;globalThis.document=w.document;t.after(()=>{delete globalThis.document;w.close()});let n=0;
 const f=await setup(t,0,{handle(req,res){if(req.url!='/v1/responses'||++n!==1)return false;res.writeHead(429).end('{}');return true;}});
 const {host,event}=f.window(),errs=[];
 const api={chatCoreCommand:(name,data)=>host.route(event,name,data,()=>a.fail('legacy')),chatCoreView:(topic,cursor,ack)=>host.view(event,cursor,ack,topic)};
 const scope={itemType:'agent',itemId:'A1',topicId:'topic_river'};
 const client=createChatCoreClient({api,getScope:()=>scope,describe:()=>({}),queue:{set(){}},history:{reconcile(){},sync(){},confirm:()=>true},stream:{startStreamingMessage(m){const d=document.createElement('div');d.className='message-item';d.dataset.messageId=m.id;d.innerHTML='<div class="details-and-bubble-wrapper"><div class="md-content"></div></div>';document.body.append(d)},appendStreamChunk(){},discardStreamingMessage(){},projectStreamTerminal(){}},reportError:(l,e)=>errs.push(e.stack)});
 try{client.watch();await wait(60);const done=f.send('probe');let clicked=false;
 for(let i=0;i<150;i++){const btn=document.querySelector('[data-fold-wait] button');if(btn&&!clicked){console.log('UI',btn.parentNode.parentNode.textContent);btn.click();clicked=true}if(document.querySelector('summary'))break;await wait(12)}
 const row=(await done).at(-1);console.log('terminal',row.finishReason,'summary',document.querySelector('summary')?.textContent,'errors',errs.slice(0,1));a.ok(clicked);a.match(document.querySelector('summary').textContent,/已恢复/);a.equal(document.querySelectorAll('[data-fold-wait]').length,0);a.ok(row.foldRetries[0].waited<730);a.equal(errs.length,0);
 }finally{client.dispose()}
});
