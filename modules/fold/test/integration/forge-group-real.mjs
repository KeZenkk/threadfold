import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {serveWorkspaceForge} from '../../forge-host.mjs';
import {loadForge} from '../../native/forge-client.mjs';
import {manifest,confirmed} from '../../../shared/forge-group.mjs';
const require=createRequire(import.meta.url),bridge=require('../../../ipc/projectForgeHandlers.js');
test('group undo: subset, stale second file, one receipt after disconnect, undo undo',async t=>{
 const tmp=await mkdtemp(join(tmpdir(),'pf-group-')),root=join(tmp,'profile'),ws=join(tmp,'ws'),dir=join(tmp,'state');
 const routes=new Map(),events=[],fetch=globalThis.fetch;let host;
 t.after(async()=>{globalThis.fetch=fetch;bridge.dispose();await host?.close();await rm(tmp,{recursive:true,force:true,maxRetries:5});});
 await mkdir(ws);await mkdir(root);
 const open=()=>serveWorkspaceForge({serviceDir:process.env.FOLD_PF_MODULE,workspaces:[{alias:'sample',path:ws}],dir,root});
 host=await open();const client=await loadForge(root,{ownerId:'Test',topicId:'group_proof'},{});let serial=0;
 const call=async(name,args)=>{const r=await client.call({name,args,runId:'test',callId:'call'+ ++serial,agent:'Test'},AbortSignal.timeout(12000));assert.equal(r.state,'returned',r.text);return r;};
 bridge.initialize({appDataRoot:root,ipcMain:{handle:(n,f)=>routes.set(n,f),removeHandler:n=>routes.delete(n)},subscriptions:{declare(){},publish:(_t,_k,_c,msg)=>events.push(msg)}});
 const req=async(k,...a)=>{const r=await routes.get('project-forge:'+k)({},...a);assert.equal(r.success,true,r.error);return r.data;};
 const send=require('../../../../preloads/api/projectForge.js').api.projectForgeUndoGroup.build({ipcRenderer:{invoke:(c,p)=>routes.get(c)({},p)}});
 const group=async p=>{const r=await send(p);assert.equal(r.success,true,r.error);return r.data;};
 await call('forge_create_project',{workspace:'sample',name:'Undo'});
 const projectId=(await req('list-projects',{}))[0].id;
 const paths=['a.js','b.js','c.js'],read=()=>Promise.all(paths.map(f=>readFile(join(ws,f),'utf8')));
 const a='\ufefflet a=10;\r\nlet b=0;\r\n',b=a.replace('10','20');
 for(const f of paths)await writeFile(join(ws,f),a);
 const created=await call('forge_edit_code',{projectId,files:paths.map(path=>({path,edits:[{target:'let a=10;',replace:'let a=20;'}]})),reason:'batch'});
 assert.deepEqual(await read(),[b,b,b],created.text);
 const latest=async()=> (await req('get-project',projectId)).timeline[0].id;
 const batchId=await latest();
 const plan=async batchId=>{
   const {nodes}=await req('get-batch',projectId,batchId);
   const ids=nodes.filter(n=>n.file_path!=='c.js').map(n=>n.id).sort((a,b)=>a-b);assert.equal(ids.length,2);
   const base={projectId,batchId,ids,signature:'User'};
   const {rows,requestId}=await group({...base,dryRun:true});
   return {...base,rows:manifest(rows,ids),requestId,dryRun:false};
 };
 const later=b.replace('b=0','b=1');await writeFile(join(ws,'a.js'),later);
 const stale=await plan(batchId);
 await writeFile(join(ws,'b.js'),b.replace('20','25'));
 assert.equal((await group(stale)).status,'conflict');assert.deepEqual(await read(),[later,b.replace('20','25'),b]);assert.equal(await latest(),batchId);
 await assert.rejects(plan(batchId),/冲突|重叠/);
 await writeFile(join(ws,'b.js'),b);
 // A concurrent editor writes AFTER the host has completed its combined preflight.
 const race=await plan(batchId),pf=require(join(process.env.FOLD_PF_MODULE,'ProjectForgeService.js'));
 const processCall=pf.processToolCall;let raced=false;
 pf.processToolCall=async function(args,...rest){
   if(args.operationId==='pf-'+race.requestId){
      raced=true;await writeFile(join(ws,'b.js'),b.replace('20','27'));
   }
   return processCall.call(this,args,...rest);
 };
 let interrupted;
 try { interrupted=await group(race); } finally { pf.processToolCall=processCall; }
 assert.ok(raced);assert.notEqual(interrupted.status,'ok');
 assert.deepEqual(await read(),[later,b.replace('20','27'),b]);assert.equal(await latest(),batchId);
 await writeFile(join(ws,'b.js'),b);
 const write=await plan(batchId);
 await assert.rejects(group({...write,ids:write.ids.slice(1)}));
 await assert.rejects(group({...write,rows:write.rows.map(r=>({...r,targetHash:r.expectedHash}))}));
 await call('forge_update_todos',{projectId,add:'unrelated'});
 const sent=[];
 globalThis.fetch=async(url,o)=>{const {method}=JSON.parse(o.body);sent.push(method);const r=await fetch(url,o);if(method==='undoGroupV1'){await r.text();throw Error('lost');}return r;};
 const result=await group(write);globalThis.fetch=fetch;
 assert.deepEqual(sent,['undoGroupV1','restoreStatus']);assert.ok(confirmed(result,write),JSON.stringify(result));
 assert.deepEqual(await read(),[later.replace('20','10'),a,b]);assert.equal(events.length,1);assert.equal(await latest(),result.batchId);
 assert.equal((await req('get-batch',projectId,result.batchId)).nodes.length,2);
 await assert.rejects(group(write));await host.close();host=await open();
 const redo=await plan(result.batchId);assert.ok(confirmed(await group(redo),redo));assert.deepEqual(await read(),[later,b,b]);
});
