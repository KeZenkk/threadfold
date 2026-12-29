import a from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {openConfiguredFold} from '../../native/deployment.mjs';
import {sealHeliumGrant} from '../../native/helium-provider.mjs';

export const model='aistudio/gemini-helium';
export const endpoint='https://gateway.example.invalid/v1/chat/completions';
export const topic={ownerType:'agent',ownerId:'Maple',topicId:'new'};
export const scope={itemType:'agent',itemId:'Maple',topicId:'new'};
export const grant=()=>({profileId:randomUUID(),serviceId:randomUUID(),epoch:1,maxRequests:12,maxInput:4096,maxOutput:512});
// Fake only. This is a test double for the Electron safeStorage contract.
export function fakeStorage() {
  return {available:true,opens:0,isEncryptionAvailable(){return this.available;},getSelectedStorageBackend:()=>'kwallet6',
    encryptString(s){return Buffer.from(s).reverse();},
    decryptString(b){this.opens++; return Buffer.from(b).reverse().toString();}};
}
export async function sandbox(t,post) {
  const wire=[],policy=grant(),token='test-opaque-'+randomUUID(),storage=fakeStorage();
  const root=await fs.mkdtemp(join(tmpdir(),'vcpchat-e2-'));
  let host,ticket;
  const close=async()=>{if(host) a(await host.drain());host=undefined;};
  t.after(async()=>{try{await close();}finally{ticket?.revoke();await fs.rm(root,{recursive:true,maxRetries:4});}});
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    const ok=String(url)===endpoint && init.method==='POST' && init.redirect==='manual' && init.credentials==='omit' &&
      init.headers.authorization==='Bearer '+token && body.model===model && !init.body.includes(token);
    wire.push({ok,body});a(ok);return post(init,wire.length,body);
  });
  const config={provider:'helium',enabled:true,routing:'new',version:1,profileId:policy.profileId};
  const agent={name:'Maple',model,systemPrompt:'Hello {{AgentName}}',contextTokenLimit:16384,maxOutputTokens:800,top_p:0.8,top_k:4,temperature:0,streamOutput:true,topics:[]};
  const write=(file,data)=>fs.writeFile(join(root,file),JSON.stringify(data));
  const save=patch=>write('Agents/Maple/config.json',Object.assign(agent,patch));
  await fs.mkdir(join(root,'Agents','Maple'),{recursive:true});await save();await write('settings.json',{});await write('fold-runtime.json',config);
  const wc={mainFrame:{url:pathToFileURL(join(root,'main.html')).href},getURL:()=>wc.mainFrame.url,isDestroyed:()=>false};
  const context={root,app:{getAppPath:()=>root},getWindow:()=>({webContents:wc})};
  const env={VCPCHAT_APP_DATA_DIR:root};
  async function open(extra={}) {
    await close();const buf=Buffer.from(token);ticket=sealHeliumGrant(policy,buf,storage);a(buf.every(v=>v===0));
    host=await openConfiguredFold({...context,heliumGrant:ticket,...extra},env);return host;
  }
  async function enroll(id){await host.reserveCreation('Maple',id,2);agent.topics.push({id,createdAt:2});await save();await host.enroll('Maple',id);}
  async function create(){await open();await enroll('new');return host;}
  async function send(content,dest=topic){
    const receipt=await host.route({sender:wc,senderFrame:wc.mainFrame},'submit',{topic:dest,trigger:'reply',message:{role:'user',name:'Test',timestamp:Date.now(),content,id:'msg_'+randomUUID(),attachments:[]}},()=>a.fail('fallback'));
    await t.waitFor(()=>a(!host.active),{timeout:6000,interval:10});return receipt;
  }
  async function verifyDisk(...strings){
    for(const f of await fs.readdir(root,{recursive:true})) {
      const file=join(root,f);if(!(await fs.lstat(file)).isFile()) continue;
      const bytes=await fs.readFile(file);for(const s of [token,...strings])a(!bytes.includes(s),f);
    }
  }
  return {root,open,close,env,config,context,storage,policy,write,save,enroll,create,send,wire,verifyDisk,get ticket(){return ticket;}};
}
