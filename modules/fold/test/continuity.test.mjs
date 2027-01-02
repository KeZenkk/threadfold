import test from 'node:test';
import a from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {JSDOM} from 'jsdom';
import {setup} from './desktop-retry-fixture.mjs';
import {createChatCoreClient} from '../../renderer/chatCoreClient.js';
const until=async fn=>{for(let i=0;i<350;i++){if(fn())return;await wait(10)}a.fail('not reached: '+fn)};
const A={ownerType:'agent',ownerId:'A1',topicId:'topic_river'},B={...A,ownerId:'Pi'},C={...A,topicId:'topic2'};
const scope=t=>t&&({itemId:t.ownerId,itemType:'agent',topicId:t.topicId});
const base={describe:()=>({}),queue:{set(){}},history:{reconcile(){},sync(){},confirm:()=>true},stream:{startStreamingMessage(m){const d=document.createElement('div');d.className='message-item';d.dataset.messageId=m.id;d.innerHTML='<div class="details-and-bubble-wrapper"><div class="md-content"></div></div>';document.body.append(d)},appendStreamChunk(){},discardStreamingMessage(){},projectStreamTerminal(){}}};
test('two live topics survive deselection and reattachment, last finish clears wave',async t=>{
 const w=new JSDOM('<ul><li><i class="stream-speaking-indicator" hidden></i></li></ul>',{runScripts:'outside-only'}).window;t.after(()=>w.close());
 const src=readFileSync(new URL('../../itemListManager.js',import.meta.url),'utf8');
 w.eval(src.replace('const itemElements = new Map();',`const itemElements=new Map([['agent:A1',document.querySelector('li')]]);itemListUl=document.querySelector('ul');`));
 const li=w.document.querySelector('li'), wave=li.firstChild,events=[],errs=[];let target=scope(A),finish,frames=0;
 const api={onChatCoreFinished(fn){finish=fn;return ()=>{finish=null}},async chatCoreView(topic,c,ack){if(!topic)return {success:false,error:'DENIED'};if(!c)return {success:true,pilot:'pilot'};if(ack)return {closed:true};frames++;return {success:true,frame:{activity:[{id:'r1',topic:A},{id:'r2',topic:C}]}}}};
 const client=createChatCoreClient({...base,api,getScope:()=>target,onActivity:e=>{events.push(e.type);w.itemListManager.consumeStreamActivityEvent(e)},reportError:(...args)=>errs.push(args[1])});t.after(()=>client.dispose());
 let count=0;for(const x of [A,null,B,null,A,null]){target=scope(x);client.watch();if(x){++count;await until(()=>frames===count)}await wait(12);a.equal(li.dataset.activeStreamCount,'2');a.equal(wave.hidden,false)}
 a.deepEqual(events,['start','start']);finish({id:'r1',topic:A,fold:true});a.equal(li.dataset.activeStreamCount,'1');a.equal(wave.hidden,false);finish({id:'r2',topic:C,fold:true});a.equal(wave.hidden,true);a.deepEqual(errs,[]);
});
for(const stop of [false,true])test('real Fold slow 429 in flight '+(stop?'stop':'success'),{timeout:12000},async t=>{
 const w=new JSDOM('<main/>').window;globalThis.document=w.document;t.after(()=>{delete globalThis.document;w.close()});let n=0,release;const gate=new Promise(r=>release=r);
 const f=await setup(t,0,{async handle(req,res){if(req.url!='/v1/responses')return false;if(++n===1){res.writeHead(429).end('{}');return true}if(n===2)await gate;return false;}});
 const {host,event}=f.window(),errs=[];const api={chatCoreCommand:(name,data)=>host.route(event,name,data,()=>a.fail('legacy')),chatCoreView:(topic,cursor,ack)=>host.view(event,cursor,ack,topic)};
 const client=createChatCoreClient({...base,api,getScope:()=>scope(A),reportError:(l,e)=>errs.push(e.stack)});
 try{client.watch();await wait(60);const done=f.send('test');const badge=()=>document.querySelector('[data-fold-wait]');await until(badge);const box=badge();box.querySelector('button').click();await until(()=>n===2);await wait(150);a.equal(badge(),box);a.match(box.textContent,/等待上游响应/);a.equal(box.querySelector('button').disabled,true);if(stop){box.querySelectorAll('button')[1].click();await wait(100)}release();const result=(await done).at(-1);await until(()=>document.querySelector('summary'));a.equal(badge(),null);a.equal(result.finishReason,stop?'cancelled':'completed');a.match(document.querySelector('summary').textContent,stop?/已停止/:/已恢复/);a.deepEqual(errs,[]);if(stop)a.equal(n,2);
 }finally{release();client.dispose()}
});
