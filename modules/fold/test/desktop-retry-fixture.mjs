import {transcript,reply} from './fixtures/responses.mjs';
import {instruction} from '../native/desktop-ink.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { openConfiguredFold } from '../native/deployment.mjs';
import { createModelKeyStore } from '../native/model-keys.mjs';
import { provisionRiver, loadRiver, forgetRiver } from '../native/river.mjs';

const safe = { isEncryptionAvailable:()=>true, encryptString:s=>Buffer.from(s), decryptString:b=>b.toString() };
const agent = 'A1', model = 'synthetic', template = '{{agent:Fixture}}', topicId = 'topic_river';
export async function setup(t,pairs=0,scenario) {
  const root = await mkdtemp(join(tmpdir(),'fold-river-'));
  const requests=[], lookups=[];
  let host, reject=false, grant, intercept;
  const server = createServer(async (req,res) => {
    let source=''; for await (const buf of req) source+=buf;
    const raw = JSON.parse(source);
    const body = req.url==='/v1/responses'?transcript(req,raw):raw;
    res.setHeader('content-type','application/json');
    if(req.url==='/v1/responses')scenario?.wire?.(raw);
    if (scenario?.handle && await scenario.handle(req,res,body)) return;
    if (req.url==='/v1/threadfold/context') {
      lookups.push({body,auth:req.headers.authorization});
      if(reject) return res.writeHead(403).end('{}');
      if(intercept) return intercept(res);
      return res.end(JSON.stringify({version:1,...(body.todo?{ticket:'c'.repeat(64)}:{}),system:'已展开角色',optional:`合成资料${lookups.length} {{Date}}`}));
    }
    requests.push({body,raw,auth:req.headers.authorization,url:req.url});
    const use = requests.length===1;
    const message = scenario?.answer ? scenario.answer(requests.length,body) : use ? {role:'assistant',content:'',tool_calls:[{id:'call1',type:'function',function:fcFunction('calculator',{op:'multiply',a:3,b:7})}]} : {role:'assistant',content:'终稿21'};
    if(req.url==='/v1/chat/completions' && scenario?.chatReply)return res.end(JSON.stringify({id:'chatcmpl-'+requests.length,model,choices:[{index:0,message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));
    res.end(reply(requests.length,message,scenario?.usage?.(requests.length)));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await host?.drain();await scenario?.close?.();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true,maxRetries:5});});
  const port=server.address().port, origin=`http://127.0.0.1:${port}`;
  const json=(path,obj)=>writeFile(join(root,path),JSON.stringify(obj));
  const profileId=randomUUID();
  await mkdir(join(root,'Agents',agent),{recursive:true});
  await json('daily.json',{version:1,profileId,serviceId:randomUUID()});
  await json('fold-runtime.json',{version:1,enabled:true,provider:'desktop',routing:'new',profileId});
  const config={id:agent,name:'角色',systemPrompt:template,model,streamOutput:scenario?.stream===true,topics:[]};
  const save=()=>json(`Agents/${agent}/config.json`,config);
  await save();
  await json('settings.json',{vcpServerUrl:origin,vcpApiKey:''});
  await createModelKeyStore(root,safe).saveForServerUrl(origin,'model-key-999');
  grant=await provisionRiver(root,safe,agent,scenario?.riverPort??port,pairs,!!scenario?.todo);
  if(scenario?.bind)await scenario.bind({root,agent,topic:topicId,origin,model,template});
  const wc={mainFrame:{url:pathToFileURL(join(root,'main.html')).href},getURL:()=>wc.mainFrame.url,isDestroyed:()=>false};
  async function open(){host=await openConfiguredFold({root,flowForTopic:scenario?.flowForTopic,retryTransient:true,app:{getAppPath:()=>root},getWindow:()=>({webContents:wc}),safeStorage:safe},{VCPCHAT_APP_DATA_DIR:root});}
  await open();
  const createdAt=Date.now();
  await host.reserveCreation(agent,topicId,createdAt);
  config.topics.push({id:topicId,createdAt,name:'test'}); await save(); await host.enroll(agent,topicId);
  await scenario?.enrolled?.({grant,root,agent,topic:topicId});
  async function send(content, attachments=[]) {
    const result=await host.route({sender:wc,senderFrame:wc.mainFrame},'submit',{topic:{ownerType:'agent',ownerId:agent,topicId},trigger:'reply',message:{id:`msg_${randomUUID()}`,role:'user',name:'用户',timestamp:Date.now(),attachments,content}},()=>assert.fail('legacy'));
    assert.equal(result.success,true);
    const end=Date.now()+(scenario?30000:5000);
    while(host.active&&Date.now()<end) await new Promise(r=>setTimeout(r,10));
    assert.ok(!host.active);
    return host.inspectRows({itemId:agent,topicId});
  }
  const event={sender:wc,senderFrame:wc.mainFrame},topic={ownerType:'agent',ownerId:agent,topicId};
  const watch=async()=>{
    const {pilot:cursor}=await host.view(event,undefined,0,topic);
    let ack=0;
    return {async state(){const r=await host.view(event,cursor,ack,topic);if(r.frame)ack++;return r.frame?.foldPressure;},
      request:(runId,hop)=>host.route(event,'fold-compact',{topic,cursor,runId,hop},()=>assert.fail('legacy'))};
  };
  return {send,watch,window:()=>({host,wc,event}),requests,lookups,grant,root,origin,deny:()=>{reject=true;},intercept:fn=>{intercept=fn;},
    switchModel:async id=>{config.model=id;await save();},
    chatModels:async ids=>{config.foldChatModels=ids;await save();},
    native:async mapping=>{config.foldNativeProtocols=mapping;await save();},
    efforts:async rows=>{config.foldEffortPresets=rows;await save();},
    editCard:async text=>{config.systemPrompt=text;await save();},
    shutdown:async()=>{assert.ok(await host.drain());host=null;},
    reopen:async()=>{if(host)assert.ok(await host.drain());await open();}};
}

const fcFunction = (tool,args) => ({name:'fc',arguments:JSON.stringify({tool,...args})});
