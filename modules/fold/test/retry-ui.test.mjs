import test from 'node:test';
import a from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {fetchCatalog} from '../native/catalog-fetch.mjs';
import {setup} from './desktop-retry-fixture.mjs';
import {renderSchemaSection} from '../../settings/render/field-renderer.js';
import {serverConnectionSection as schema} from '../../settings/schema/server-connection.js';
import {applySettings,collectSettings} from '../../settings/value-semantics.js';
import {createChatCoreClient} from '../../renderer/chatCoreClient.js';
const tick=()=>new Promise(r=>setTimeout(r,15));
function dom(t){const w=new JSDOM('<form></form>').window;globalThis.document=w.document;t.after(()=>{delete globalThis.document;w.close()});return w.document;}
test('global list preference roundtrip, missing preference defaults to OpenAI',t=>{
 const d=dom(t), form=d.querySelector('form');form.append(...renderSchemaSection(schema,d));const c=form.querySelector('#modelCatalogProtocol');a.equal(c.value,'openai');a.equal(c.options.length,3);a.ok(form.textContent.includes('只影响刷新列表'));
 for(const protocol of ['gemini','anthropic','openai']){c.value=protocol;const saved=collectSettings([schema],{form,settingsManager:{completeVcpUrl:v=>v}});a.equal(saved.modelCatalogProtocol,protocol);c.value='';applySettings([schema],form,saved);a.equal(c.value,protocol);a.ok(!('foldNativeProtocols'in saved))}
});
for (const protocol of ['openai','anthropic','gemini']) test('HTTP listing '+protocol,async t=>{
 const seen=[],google=protocol==='gemini',claude=protocol==='anthropic';const server=createServer((req,res)=>{
 seen.push(req);let page=seen.length===1;
 res.end(JSON.stringify(google?{models:[{name:'models/'+(page?'A':'B')},{name:'models/embedding',supportedGenerationMethods:['embedContent']}],nextPageToken:page?'a&b':null}:{data:[{id:page?'A':'B'}],has_more:page,last_id:'A'}));
 });await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const data=await fetchCatalog('http://127.0.0.1:'+server.address().port,'example-value',protocol);
 a.deepEqual(data.map(r=>r.id),protocol==='openai'?['A']:['A','B']);a.equal(seen[0].url,google?'/v1beta/models':'/v1/models');
 if(claude)a.equal(seen[1].url,'/v1/models?after_id=A');if(google)a.equal(seen[1].url,'/v1beta/models?pageToken=a%26b');
 for(const r of seen){a.equal(r.headers.authorization,google||claude?undefined:'Bearer example-value');a.equal(r.headers['x-goog-api-key'],google?'example-value':undefined);a.equal(r.headers['x-api-key'],claude?'example-value':undefined);a.ok(!r.url.includes('example-value'));}
});
test('list refuses redirects and repeated cursors',async()=>{
 const api='https://fixture.invalid';await a.rejects(fetchCatalog(api,'synthetic','anthropic',async(_,init)=>{a.equal(init.redirect,'manual');return Response.redirect('https://other.invalid')}),/CATALOG_HTTP_302/);
 let n=0;await a.rejects(fetchCatalog(api,'synthetic','gemini',async()=>{a.ok(++n<=2);return Response.json({models:[],nextPageToken:'k'})}),/CATALOG_FORMAT/);a.equal(n,2);
});
test('stop during 429 countdown sends no further POST',async t=>{
 let n=0;const f=await setup(t,0,{handle(req,res){if(req.url!='/v1/responses')return false;n++;res.writeHead(429).end('{}');return true;}});
 const {host,event}=f.window();const pending=f.send('stop');for(let i=0;i<100&&!n;i++)await tick();a.equal(n,1);await tick();const id=host.activity()[0].id;
 const result=await host.route(event,'stop',{topic:{ownerType:'agent',ownerId:'A1',topicId:'topic_river'},reply:id,retractWithinMs:0},()=>a.fail('legacy'));a.ok(result.success);await pending;await new Promise(r=>setTimeout(r,850));a.equal(n,1);
});
test('DOM progress follows the current reply only',async t=>{
 const d=dom(t),id=randomUUID(),topic={ownerType:'agent',ownerId:'A1',topicId:'t'};const row=d.createElement('div');row.className='message-item';row.dataset.messageId=id;row.innerHTML='<div class="details-and-bubble-wrapper"><div class="md-content"></div></div>';d.body.append(row);
 let receive;const client=createChatCoreClient({api:{chatCoreView:(_,pilot)=>pilot?new Promise(r=>receive=r):{success:true,pilot:'q'}},getScope:()=>({itemType:'agent',itemId:'A1',topicId:'t'}),describe:()=>({}),history:{},stream:{startStreamingMessage(){},discardStreamingMessage(){}}});client.watch();t.after(()=>client.dispose());
 for(const text of ['HTTP 429 · 3 秒后重试 2/5','HTTP 429 · 2 秒后重试 2/5','']){await tick();receive({success:true,frame:{turns:[{id,topic,phase:'streaming',retryStatus:text}]}});await tick();a.equal(row.textContent,text);a.equal(row.querySelector('.md-content').textContent,'');}
});
