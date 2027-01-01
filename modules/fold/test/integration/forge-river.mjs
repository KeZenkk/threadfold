// Node 24; explicitly give both installed source roots. Only synthetic data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {serveForge} from '../../forge-host.mjs';
import {setup,forgeAnswer} from '../native-river.test.mjs';

test('real ProjectForge -> one native aggregate scope -> one Todo delta -> release on Run end', async t=>{
  const {FOLD_VCP_ROOT:vcp,FOLD_PF_MODULE:serviceDir}=process.env;
  assert.ok(vcp && serviceDir && isAbsolute(vcp) && isAbsolute(serviceDir));
  const load=createRequire(join(vcp,'package.json'));
  const express=load('express'),app=express();
  const {mountThreadfoldContext}=load('./routes/threadfoldContext');
  const agents=load('./modules/agentManager');
  t.mock.method(agents,'isAgent',name=>name==='Fixture');
  t.mock.method(agents,'getAgentPrompt',async()=>'角色 [[灯塔|航线日记本:1.5::RiverMemo::RoleValve@User>=1]]');
  t.mock.method(load('./Plugin/RAGDiaryPlugin/SemanticGroupManager').prototype,'initialize',async()=>{});
  const rag=Object.create(load('./Plugin/RAGDiaryPlugin/RAGDiaryPlugin'));
  const queries=[],paths=[];
  rag.pushVcpInfo=()=>{};
  rag._processRAGPlaceholder=async()=> '初始参考';
  rag.searchMemory=async q=>{queries.push(q);return {direct:[{diary:'航线',text:'目标命中',score:.95},{diary:'未授权',text:'禁止外发',score:.97}]};};
  const manager={messagePreprocessors:new Map([['RAGDiaryPlugin',rag]]),getIndividualPluginDescriptions:()=>new Map(),getAllPlaceholderValues:()=>new Map(),
    async executeMessagePreprocessor(_,messages,cfg){
      const content=await rag._processSingleSystemMessage(messages[0].content,[1],'启动','','',3,[],new Set(),false,0.15,0.5,{},[],new Set(),messages,[],[],false,{grantTodoDiary:cfg.grantTodoDiary});
      return [{role:'system',content}];
    }};
  app.use(express.json());app.use((req,res,next)=>{paths.push([req.path,Object.keys(req.body).sort()]);next();});
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const tmp=await mkdtemp(join(tmpdir(),'fold-chain-')),workspace=join(tmp,'src');let forge;
  t.after(async()=>{await forge?.close();await new Promise(r=>server.close(r));await rm(tmp,{recursive:true,force:true,maxRetries:5});});
  await mkdir(workspace);
  const {send,requests,reopen}=await setup(t,0,{todo:true,riverPort:server.address().port,answer:forgeAnswer,
    async enrolled({root,agent,topic,grant}){
      mountThreadfoldContext(app,{manager,grants:JSON.stringify(grant)});
      forge=await serveForge({serviceDir,workspace,dir:join(tmp,'state'),root,agent,topic,allowTodos:true,approve:async()=>false});
    }});
  const rows=await send('启动');
  assert.deepEqual(queries,[{query:'合成任务',diaries:['灯塔','航线'],k:6,associate:false}]);
  assert.equal(requests.length,4);assert.match(requests[2].body.messages.at(-2).content,/GetProject returned/);
  assert.match(requests[2].body.messages.at(-1).content,/目标命中/);
  assert.equal(paths.length,3);assert.deepEqual(paths.slice(1).map(x=>x[1]),[['events','ticket','version'],['close','ticket','version']]);
  assert.doesNotMatch(JSON.stringify(requests),/禁止外发/);assert.doesNotMatch(JSON.stringify(rows),/目标命中/);
  assert.equal(rows.at(-1).content,'工程回答');
  await forge.close();await reopen();await send('收工');
  assert.equal(paths.length,4);assert.ok(!paths.at(-1)[1].includes('todo'));
  assert.doesNotMatch(JSON.stringify(requests[4].body.messages),/目标命中|forge_update_todos|tool_calls/);
});

test('real Forge closes Todo; native FC folds the old batch, keeps both Todo leaves, reopens original by ID',async t=>{
  const {configureArchive}=await import('../../archive-grant.mjs');
  const {writeFile}=await import('node:fs/promises');
  const tmp=await mkdtemp(join(tmpdir(),'fold-origin-')),workspace=join(tmp,'src');
  await mkdir(workspace);await writeFile(join(workspace,'report.txt'),'OLD_REPORT_76\n'+'水'.repeat(2500));
  const events=[];let forge,id;
  const batch=(...tools)=>({role:'assistant',content:'',tool_calls:tools.map(([id,name,args])=>({id,type:'function',function:{name:'fc',arguments:JSON.stringify({tool:name,...args})}}))});
  const scenario={todo:true,
    async close(){await forge?.close();await rm(tmp,{recursive:true,force:true,maxRetries:4});},
    async enrolled({root,agent,topic}){forge=await serveForge({serviceDir:process.env.FOLD_PF_MODULE,workspace,dir:join(tmp,'state'),root,agent,topic,allowTodos:true,approve:async()=>false});},
    handle(req,res,body){
      if(req.url!=='/v1/threadfold/context/todo')return false;
      if(body.close){res.writeHead(204).end();return true;}
      events.push(body.events);res.end(JSON.stringify({version:1,delta:'LEAF_'+events.length}));return true;
    },
    answer(n,body){
      if(n===1)return forgeAnswer(1);
      if(n===2)return batch(['a','forge_update_todos',{add:'阶段甲\n阶段乙'}],['b','forge_update_todos',{doing:'1'}],['c','forge_read_code',{path:'report.txt'}],['d','read_note',{name:'large.md'}]);
      if(n===3)return batch(['e','forge_update_todos',{done:'1',doing:'2'}]);
      if(n===5)return batch(['f','archive_recall',{action:'search',query:'OLD_REPORT_76'}]);
      if(n===6){id=JSON.parse(body.messages.at(-1).content).items[0]?.blockId;return batch(['g','archive_recall',{action:'read',blockId:id}]);}
      return {role:'assistant',content:'阶段终稿'};
    }};
  const {send,requests,root,shutdown,reopen}=await setup(t,0,scenario);
  await mkdir(join(root,'notes'));await writeFile(join(root,'notes','large.md'),'LARGE_ORIGINAL_'+'浪'.repeat(7200));
  await shutdown();await configureArchive(root,'A1','topic_river','on');await reopen();
  const rows=await send('开始');assert.equal(rows.at(-1).content,'阶段终稿');
  assert.deepEqual(events.map(x=>x[0].seq),[1,2]);
  const prior=requests[2].body.messages,after=requests[3].body.messages;
  const old=prior.find(x=>x.tool_call_id==='c').content;
  assert.match(old,/OLD_REPORT_76/);assert.match(prior.at(-1).content,/LEAF_1/);
  const summary=after.findIndex(x=>x.role==='assistant'&&x.content?.startsWith('[T1 sb:'));
  assert.ok(summary>=0);assert.match(after[summary+1].content,/LEAF_1/);
  assert.equal(after.at(-2).tool_call_id,'e');assert.match(after.at(-1).content,/LEAF_2/);
  assert.doesNotMatch(JSON.stringify(after),/OLD_REPORT_76|LARGE_ORIGINAL_/);
  await writeFile(join(workspace,'report.txt'),'CHANGED');await reopen();await send('找原文');
  assert.doesNotMatch(JSON.stringify(requests[4].body),/OLD_REPORT_76|LEAF_/);
  const hit=JSON.parse(requests[5].body.messages.at(-1).content).items[0];
  assert.ok(after[summary].content.includes(hit.shadowedBy));assert.equal(hit.blockId,id);
  assert.equal(JSON.parse(requests[6].body.messages.at(-1).content).text,old.slice(0,4000));
});
