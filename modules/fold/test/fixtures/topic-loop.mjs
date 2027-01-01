import a from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createModelProfile } from '../../runtime/model-profile.mjs';

export const frame = (content, finish_reason, usage) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { content }, finish_reason }], usage,
}) + '\n\n';
export const toolCall = (index, id, name, args) => ({
  index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});
export const toolReply = (...tool_calls) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }],
}) + '\n\n';
export const done = 'data: [DONE]\n\n';
export const toolNames = req => req.tools.map(tool => tool.function.name).sort();
export const lastToolReceipt = req => req.messages.filter(m => m.role === 'tool').at(-1);

// Some Windows test hosts allocate low ephemeral ports. A listening TCP
// server on a Fetch bad port is unreachable even before dispatcher.dispatch.
// WHATWG Fetch §2.9, ports >=1024; select only before publishing a fixture URL.
const blocked=new Set([1719,1720,1723,2049,3659,4045,4190,5060,5061,6000,6566,
  6665,6666,6667,6668,6669,6679,6697,10080]);
export async function listenFixture(server) {
  for (let i=0;i<8;i++) {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const {port}=server.address();
    if (port>=1024 && !blocked.has(port)) return;
    await new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
  }
  throw Error('NO_FETCH_FIXTURE_PORT');
}

export async function loopback(t, reply) {
  const requests = [], wireBytes = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    wireBytes.push(bytes.length);
    const body = bytes.toString('utf8');
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    reply(res, requests.length);
  });
  await listenFixture(server);
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const profile = modelId => createModelProfile({ baseUrl, modelId, contextWindow: 4096, maxTokens: 64 }, 'test-only');
  return { requests, profile, wireBytes };
}

export function input(user, delta = () => {}) {
  const runId = randomUUID();
  return { runId, delta, signal: AbortSignal.timeout(4000), history: { turns: [{ runId, user, status: 'pending' }] } };
}

// Independent deployment tests and full host integration share a local issuer.
const topic={ownerType:'agent',ownerId:'Cedar',topicId:'new'};
const key='local-only-'+randomUUID().replaceAll('-','');
const old={...topic,topicId:'existing'};
async function setup(t) {
  const root=await fs.mkdtemp(join(tmpdir(),'fold-local-'));
  let host;
  const server=createServer(), requests=[];
  let barrier;
  t.after(async()=>{
    try { if(host) a(await host.drain()); }
    finally { server.closeAllConnections();server.close();await fs.rm(root,{recursive:true,force:true,maxRetries:5}); }
  });
  const {openConfiguredFold}=await import('../../native/deployment.mjs');
  await listenFixture(server);
  const port=server.address().port;
  server.on('request',async(req,res)=>{
    const chunks=[];
    for await(const b of req) chunks.push(b);
    const raw=new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks));
    requests.push({url:req.url,ok:req.headers.authorization==='Bearer '+key,body:JSON.parse(raw)});
    if(barrier) await barrier.promise;
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{index:0,message:{role:'assistant',content:'ok'},finish_reason:'stop'}]}));
  });
  const grant={profileId:randomUUID(),serviceId:randomUUID(),port,models:['elm'],epoch:1,
    protocol:{json:true},keySha256:createHash('sha256').update(key).digest('hex')};
  const config={version:1,enabled:true,routing:'new',provider:'local',profileId:grant.profileId};
  const write=(file,data)=>fs.writeFile(join(root,file),JSON.stringify(data));
  const settings={vcpServerUrl:`http://127.0.0.1:${port}`,vcpApiKey:key,enableVcpToolInjection:false};
  const agent={name:'Cedar',model:'elm',streamOutput:false,topics:[{id:'existing',createdAt:1}]};
  const wc={mainFrame:{url:pathToFileURL(join(root,'main.html')).href},getURL:()=>wc.mainFrame.url,isDestroyed:()=>false};
  const context={root,app:{getAppPath:()=>root},getWindow:()=>({webContents:wc})};
  const event={sender:wc,senderFrame:wc.mainFrame};
  const env=()=>({VCPCHAT_APP_DATA_DIR:root,VCPCHAT_FOLD_LOCAL_GRANT:JSON.stringify(grant)});
  async function close(){if(host)a(await host.drain());host=null;}
  async function open(input=env()){
    await close();const {VCPCHAT_FOLD_LOCAL_GRANT:localGrant,...env}=input;
    host=await openConfiguredFold({...context,localGrant},env);return host;
  }
  const agentPath='Agents/Cedar/config.json';
  await fs.mkdir(join(root,'Agents','Cedar'),{recursive:true});
  await write(agentPath,agent);await write('settings.json',settings);
  const configure=(value=config)=>write('fold-runtime.json',value);
  async function create(){
    await configure();const h=await open();a.equal(h.productMode,true);a.equal(h.classify(old),'original');
    await h.reserveCreation('Cedar','new',2);agent.topics.push({id:'new',createdAt:2});await write(agentPath,agent);
    await h.enroll('Cedar','new');a.equal(h.classify(topic),'pilot');return h;
  }
  const send=async content=>{
    const result=await host.route(event,'submit',{topic,trigger:'reply',message:{role:'user',name:'Local',id:'msg_'+randomUUID(),timestamp:Date.now(),attachments:[],content}},()=>a.fail('legacy fallback'));
    await t.waitFor(()=>a(!host.active),{interval:8,timeout:4000});return result;
  };
  return {root,grant,env,write,settings,agent,agentPath,config,configure,open,close,create,send,requests,wc,event,
    block(){barrier=Promise.withResolvers();return barrier.resolve;}};
}
export {setup as deployment,key as localKey,topic as deploymentTopic,old as originalTopic};
