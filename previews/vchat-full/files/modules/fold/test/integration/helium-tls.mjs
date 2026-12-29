import test from 'node:test';
import a from 'node:assert/strict';
import {createServer} from 'node:https';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Agent} from 'undici';
import {listenFixture,frame,done} from '../fixtures/topic-loop.mjs';
import {sandbox,model,scope} from '../fixtures/helium.mjs';

// Requires local OpenSSL. Generate test material, never use an installed key.
async function generate() {
  const dir=await mkdtemp(join(tmpdir(),'fold-e2-tls-'));
  try {
    await writeFile(join(dir,'mock.cnf'),'[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=extensions\n[dn]\nCN=Loopback test\n[extensions]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n');
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config','mock.cnf',
      '-keyout','temporary.key','-out','temporary.crt'],{cwd:dir,stdio:'ignore',windowsHide:true,timeout:12000});
    return {key:await readFile(join(dir,'temporary.key')),cert:await readFile(join(dir,'temporary.crt'))};
  } finally {await rm(dir,{recursive:true,maxRetries:4});}
}
const sig='mockOpaqueSig+/==';
const bytes=delta=>'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:null}]})+'\n\n';
async function local(t,trusted) {
  const tls=await generate(),seen=[];
  const srv=createServer(tls,async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    const b=JSON.parse(Buffer.concat(chunks));
    const valid=req.socket.remoteAddress==='127.0.0.1' && req.socket.encrypted && req.method==='POST' && req.url==='/v1/chat/completions' &&
      /^Bearer test-opaque-[a-f\d-]+$/.test(req.headers.authorization) && !req.headers.cookie && !req.headers['openai-organization'];
    const n=seen.push({b,valid});
    if(b.stream){
      res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8'});
      if(n===1){
        res.write(bytes({role:'assistant',reasoning_content:'synthetic-thinking'}));
        res.write(bytes({tool_calls:[{id:'tool_1',index:0,type:'function',function:{name:'calculator',arguments:'{"op":"multi'}}]}));
        res.write(bytes({tool_calls:[{index:0,function:{arguments:'ply","a":1287,"b":3647}'},extra_content:{google:{thought_signature:sig}}}]}));
        res.end(frame(null,'tool_calls')+'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":8}}\n\n'+done);
      }else res.end(frame('结果为 4693689','stop')+done);
    }else{
      const call={type:'function',id:'tool_2',function:{name:'calculator',arguments:'{"op":"divide","a":4693689,"b":3}'},extra_content:{google:{thought_signature:sig}}};
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({choices:[{index:0,message:n===3?{role:'assistant',content:null,tool_calls:[call]}:{role:'assistant',content:n===4?'1564563':'再见'},finish_reason:n===3?'tool_calls':'stop'}]}));
    }
  });
  await listenFixture(srv);
  const dest=`https://127.0.0.1:${srv.address().port}/v1/chat/completions`;
  const agent=new Agent({connect:{ca:trusted?tls.cert:[],rejectUnauthorized:true}});
  t.after(async()=>{await agent.destroy();srv.closeAllConnections();srv.close();tls.key.fill(0);});
  const localFetch=globalThis.fetch;
  const p=await sandbox(t,init=>localFetch(dest,{...init,dispatcher:agent}));
  return {p,seen};
}

test('E2-A TLS local pin, SSE split signature, JSON tool follow-up and cold history',async t=>{
  const {p,seen}=await local(t,true);const h=await p.create();
  a((await p.send('请算乘积')).success);a.equal(seen.length,2);
  await p.save({streamOutput:false});a((await p.send('再除以三')).success);a.equal(seen.length,4);
  a.equal((await h.readRows(scope)).length,4);await p.open();a((await p.send('回顾')).success);
  a.equal(seen.length,5);a.equal(p.storage.opens,5);a(seen.every(({b,valid},i)=>valid && b.model===model && !('top_k' in b) && !('contextTokenLimit' in b) && b.max_tokens===512 && p.wire[i].ok));
  for(const [i,id,result] of [[1,'tool_1',4693689],[3,'tool_2',1564563]]) {
    const m=seen[i].b.messages;const call=m.at(-2).tool_calls[0];a.equal(call.id,id);a.equal(call.extra_content.google.thought_signature,sig);
    a.equal(m.at(-1).tool_call_id,id);a.equal(JSON.parse(m.at(-1).content).result,result);
  }
  a.equal(seen[1].b.messages.at(-2).reasoning_content,'synthetic-thinking');
  a.deepEqual(seen[4].b.messages.slice(1).map(x=>x.content),['请算乘积','结果为 4693689','再除以三','1564563','回顾']);
  a(!JSON.stringify(seen[4]).includes(sig));await p.close();await p.verifyDisk(sig,'synthetic-thinking');
});
test('E2-A untrusted local certificate receives no HTTP request and no retry',async t=>{
  const {p,seen}=await local(t,false);const h=await p.create();await p.send('reject');a.equal(p.wire.length,1);a.equal(seen.length,0);a.equal((await h.readRows(scope)).length,1);
});
