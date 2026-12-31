import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createDispatch,transition} from '../native/forge-dispatch.mjs';
const todo={seq:2,title:'最终标题',status:'doing',project_id:'p1'};
const response={content:[{type:'text',text:'## Todo 已更新 · fixture（`p1`）\n- 变更：#2→doing\n- 新进入 doing：#2\n### Todo（1/2）\n- [~] #2 最终标题'}],details:{command:'UpdateTodos',todos:[todo]}};
test('only a service-attested transition and final row can trigger recall',()=>{
  const args={projectId:'p1',command:'UpdateTodos',doing:'2',title:'别用这个'};
  assert.deepEqual(transition(args,response),{seq:2,title:'最终标题'});
  for(const patch of [{doing:'2,3'},{projectId:'p2'},{command:'Query'}]) assert.equal(transition({...args,...patch},response),undefined);
  for(const patch of [{isError:true},{details:{...response.details,todos:[]}},{content:[{type:'text',text:response.content[0].text.replace('- 新进入 doing：#2\n','')}]}]) assert.equal(transition(args,{...response,...patch}),undefined);
});
test('approval is one-use, abort wins, ambiguous effects block mutations even on reopen',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'fold-journal-'));

  let approved=false,calls=0,fail=false;
  const controller=new AbortController();
  const open=()=>createDispatch({dir,projectId:'p1',agent:'test',workspace:dir,approve:async()=>approved,invoke:async args=>{
    assert.equal(args.projectId,'p1'); calls++;if(fail) throw Error('lost');return response;
  }});
  let d=open();t.after(async()=>{d.close();await rm(dir,{recursive:true,force:true,maxRetries:4});});
  const runId='run1', packet=(callId,args={doing:'2'})=>({runId,callId,name:'forge_update_todos',args});
  await assert.rejects(d.call(packet('a',{projectId:'p2'}),controller.signal));
  assert.equal((await d.call(packet('b'),controller.signal)).state,'denied');
  approved=true;
  assert.deepEqual((await d.call(packet('c'),controller.signal)).entered,{seq:2,title:'最终标题'});
  await assert.rejects(d.call(packet('c'),controller.signal));
  controller.abort(); await assert.rejects(d.call(packet('d'),controller.signal));assert.equal(calls,1);
  fail=true;const signal=new AbortController().signal;
  assert.equal((await d.call(packet('e'),signal)).state,'unknown');d.close();d=open();
  await assert.rejects(d.call(packet('f'),signal));assert.equal(calls,2);
});

test('Bash nonzero is failure, timeout is unresolved and bars subsequent mutations',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'fold-journal-'));
  const dispatch=createDispatch({dir,projectId:'p1',agent:'owner',workspace:dir,approve:async()=>true,
    invoke:async req=>({content:[{type:'text',text:'fixture'}],details:req.script==='timeout'?
      {command:'Bash',status:'timeout',timedOut:true,exitCode:null}:{command:'Bash',status:'exited',exitCode:1}})});
  t.after(async()=>{dispatch.close();await rm(dir,{recursive:true,force:true});});
  const call=id=>dispatch.call({name:'forge_bash',runId:'r',callId:id,args:{script:id}},new AbortController().signal);
  assert.equal((await call('nonzero')).state,'failed');
  assert.equal((await call('timeout')).state,'unknown');
  assert.ok(dispatch.pending());await assert.rejects(call('again'));
});

test('profile mode: autoApprove multi-project calls, Todo proof per projectId, unknown recorded without locking workspace',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'fold-profile-dispatch-'));
  const seen=[];
  const dispatch=createDispatch({dir,projectId:null,agent:'Mingyue',autoApprove:true,allowTodos:true,
    invoke:async req=>{
      seen.push(req);
      if(req.command==='ListWorkspaces')return {content:[{type:'text',text:'- code'}],details:{command:'ListWorkspaces'}};
      if(req.command==='Bash')throw Error('boom');
      return {content:[{type:'text',text:'## Todo 已更新 · P（`'+req.projectId+'`）\n- 变更：#1→doing\n- 新进入 doing：#1\n### Todo（0/1）\n- [~] #1 任务甲'}],
        details:{command:'UpdateTodos',projectId:req.projectId,todos:[{project_id:req.projectId,seq:1,title:'任务甲',status:'doing'}]}};
    }});
  t.after(async()=>{dispatch.close();await rm(dir,{recursive:true,force:true,maxRetries:4});});
  const sig=new AbortController().signal;
  assert.equal((await dispatch.call({name:'forge_list_workspaces',runId:'r1',callId:'w1',args:{}},sig)).state,'returned');
  assert.equal((await dispatch.call({name:'forge_bash',runId:'r1',callId:'b1',args:{projectId:'p1',script:'echo x'}},sig)).state,'unknown');
  const todo=await dispatch.call({name:'forge_update_todos',agent:'Other',runId:'r1',callId:'t1',args:{projectId:'p2',doing:'1'}},sig);
  assert.equal(todo.state,'returned');
  assert.equal(todo.proof.projectId,'p2');
  assert.deepEqual(todo.entered,{seq:1,title:'任务甲'});
  assert.equal(seen[2].maid,'Other');
});

test('profile mode: read-only errors and bad arguments return failed instead of throwing FORGE_DENIED',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'fold-profile-readonly-'));
  const seen=[];
  const dispatch=createDispatch({dir,projectId:null,agent:'Mingyue',autoApprove:true,allowTodos:true,
    invoke:async req=>{
      seen.push(req);
      if(req.command==='CreateProject')return {content:[{type:'text',text:'created'}],details:{command:'CreateProject'}};
      throw new Error(`${req.command} requires target`);
    }});
  t.after(async()=>{dispatch.close();await rm(dir,{recursive:true,force:true,maxRetries:4});});
  const sig=new AbortController().signal;
  const search=await dispatch.call({name:'forge_action',runId:'r2',callId:'s1',args:{command:'SearchProjects',params:{query:'x'}}},sig);
  assert.equal(search.state,'failed');assert.match(search.text,/SearchProjects failed/);
  const mounts=await dispatch.call({name:'forge_action',runId:'r2',callId:'m1',args:{command:'ListMounts',params:{}}},sig);
  assert.equal(mounts.state,'failed');assert.match(mounts.text,/ListMounts failed/);
  const outline=await dispatch.call({name:'forge_action',runId:'r2',callId:'o1',args:{command:'Outline',projectId:'p1',params:{path:'a.js'}}},sig);
  assert.equal(outline.state,'failed');assert.match(outline.text,/Outline failed/);
  const bad=await dispatch.call({name:'forge_action',runId:'r2',callId:'bad1',args:{command:'NoSuchCommand',params:{}}},sig);
  assert.equal(bad.state,'failed');assert.match(bad.text,/Invalid arguments/);
  const missing=await dispatch.call({name:'forge_get_project',runId:'r2',callId:'miss1',args:{}},sig);
  assert.equal(missing.state,'failed');assert.match(missing.text,/missing required field: projectId/);
  const readQuery=await dispatch.call({name:'forge_query',runId:'r2',callId:'qread1',args:{projectId:'p1',scope:'workspace',code:'return await q.read("missing.txt");'}},sig);
  assert.equal(readQuery.state,'failed');assert.match(readQuery.text,/Query failed/);
  assert.equal(seen.at(-1).scope,'workspace');
  assert.equal(dispatch.pending(),undefined);
  const created=await dispatch.call({name:'forge_create_project',runId:'r2',callId:'cp1',args:{workspace:'code',name:'demo',dir:'threadfold-v2'}},sig);
  assert.equal(created.state,'returned');
  assert.equal(seen.at(-1).dir,'threadfold-v2');
  const writeQuery=await dispatch.call({name:'forge_query',runId:'r2',callId:'qwrite1',args:{projectId:'p1',code:'return 1;',commit:true,reason:'test'}},sig);
  assert.equal(writeQuery.state,'unknown');
  assert.match(writeQuery.text,/requires target/);
  assert.equal(dispatch.pending(),undefined);
});

test('profile mode: all ProjectForge receipt shapes (timeout, killed, eval errors, unknown commit, empty, huge utf8, missing todos) return cleanly',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'fold-profile-receipts-'));
  const dispatch=createDispatch({dir,projectId:null,agent:'Mingyue',autoApprove:true,allowTodos:true,
    invoke:async req=>{
      if(req.command==='GetProject') throw Error('no project');
      if(req.command==='UpdateTodos') return {content:[{type:'text',text:'## Todo 已更新 · P（`p1`）\n- 变更：#1→doing\n- 新进入 doing：#1\n### Todo（0/1）'}],details:{command:'UpdateTodos'}};
      if(req.command==='Bash'&&req.script==='timeout') return {isError:true,content:[{type:'text',text:'bash timed out'}],details:{command:'Bash',status:'timeout',timedOut:true,exitCode:null}};
      if(req.command==='Bash'&&req.script==='killed') return {content:[{type:'text',text:'terminated'}],details:{command:'Bash',status:'exited',signal:'SIGTERM',exitCode:null}};
      if(req.command==='EvalSymbol') return {content:[{type:'text',text:'eval issue'}],details:{command:'EvalSymbol',status:req.path}};
      if(req.command==='EditCode'&&req.reason==='unknown') return {content:[{type:'text',text:'commit unsure'}],details:{command:'EditCode',commit:{status:'unknown'}}};
      if(req.command==='ReadCode'&&req.path==='empty') return {content:[],details:{command:'ReadCode'}};
      if(req.command==='ReadCode'&&req.path==='huge') return {content:[{type:'text',text:'溟月🐋'.repeat(20000)}],details:{command:'ReadCode'}};
      return {content:[{type:'text',text:'ok'}],details:{command:req.command,status:'ok'}};
    }});
  t.after(async()=>{dispatch.close();await rm(dir,{recursive:true,force:true,maxRetries:4});});
  const sig=new AbortController().signal;
  const timed=await dispatch.call({name:'forge_bash',runId:'r3',callId:'t1',args:{projectId:'p1',script:'timeout'}},sig);
  assert.equal(timed.state,'failed');assert.match(timed.text,/status=timeout/);assert.match(timed.text,/bash timed out/);
  const killed=await dispatch.call({name:'forge_bash',runId:'r3',callId:'k1',args:{projectId:'p1',script:'killed'}},sig);
  assert.equal(killed.state,'failed');assert.match(killed.text,/signal:SIGTERM/);
  for(const st of ['unsupported','invalid_arguments','cancelled','timeout','result_limit','protocol_error','environment_error','ambiguous','not_executed']){
    const ev=await dispatch.call({name:'forge_eval_symbol',runId:'r3',callId:'ev_'+st,args:{projectId:'p1',path:st}},sig);
    assert.equal(ev.state,'failed',st);
  }
  const unk=await dispatch.call({name:'forge_edit_code',runId:'r3',callId:'u1',args:{projectId:'p1',reason:'unknown'}},sig);
  assert.equal(unk.state,'failed');assert.match(unk.text,/confirm state/);
  const todo=await dispatch.call({name:'forge_update_todos',runId:'r3',callId:'td1',args:{projectId:'p1',doing:'1',done:'2'}},sig);
  assert.equal(todo.state,'returned');assert.equal(todo.entered,undefined);
  const empty=await dispatch.call({name:'forge_read_code',runId:'r3',callId:'em1',args:{projectId:'p1',path:'empty'}},sig);
  assert.equal(empty.state,'returned');assert.match(empty.text,/empty receipt/);
  const huge=await dispatch.call({name:'forge_read_code',runId:'r3',callId:'hg1',args:{projectId:'p1',path:'huge'}},sig);
  assert.equal(huge.state,'returned');assert.ok(Buffer.byteLength(huge.text,'utf8')<=60000);assert.match(huge.text,/TRUNCATED/);
  assert.ok(huge.text.isWellFormed());
  assert.equal(dispatch.pending(),undefined);
  // Pre-execution service throws (missing project / bad workdir / realpath ENOENT) must be failed, not scary UNKNOWN.
  const preDir=join(dir,'pf-pre');
  await mkdir(preDir,{recursive:true});
  const preErrDispatch=createDispatch({dir:preDir,agent:'A1',autoApprove:true,invoke:async req=>{
    if(req.script==='after-write')throw Object.assign(Error('RemoveFile 需要 reason'),{pfCode:'PF_DISPATCHED_ERROR'});
    try {
    if(req.command==='Bash'&&req.script.includes('EXIT=0'))return {content:[{type:'text',text:'🧾 真值收据 [FAIL]'}],details:{command:'Bash',status:'exited',exitCode:0,truthReceipt:{verdict:'FAIL',maskedExitZero:true}}};
    if(req.command==='Bash')throw Error('cannot access workdir C:\\missing');
    if(req.command==='EvalSymbol'&&req.path==='a.js#fib')return {content:[{type:'text',text:'## EvalSymbol · returned\n144'}],details:{command:'EvalSymbol',status:'returned'}};
    if(req.command==='EvalSymbol'&&req.path==='nohash.mjs')throw Error('EvalSymbol requires path=file#symbol');
    if(req.command==='EvalSymbol')throw Error("ENOENT: no such file or directory, realpath 'C:\\missing.js'");
    if(req.command==='CopyCode'&&!req.after&&!req.before)throw Error('moveCode/copyCode requires after or before at the destination');
    if(req.command==='CopyCode'&&req.before==='top')throw Error('before 需要有效行号、end 或 symbol:名称：top');
    if(req.command==='RemoveFile'&&!req.reason)throw Error('RemoveFile 需要 reason（本次变动的原因，一句话即可），用于记录开发脉络。');
    if(req.command==='RegisterWorkTopic')return {content:[{type:'text',text:'ok'}],details:{command:'RegisterWorkTopic'}};
    if(req.command==='EditCode'&&req.capsuleId)return {content:[{type:'text',text:'ok'}],details:{command:'EditCode'}};
    throw Error('arbitrary future validation error');
    } catch(error) {throw Object.assign(error,{pfCode:'PF_PREFLIGHT_ERROR'});}
  }});
  try{
    for(const [id,name,args] of [
      ['pe1','forge_bash',{projectId:'p1',script:'echo hi',workdir:'missing'}],
      ['pe2','forge_eval_symbol',{projectId:'p1',path:'missing.js#f'}],
      ['pe2b','forge_eval_symbol',{projectId:'p1',path:'nohash.mjs'}],
      ['pe2c','forge_action',{command:'CopyCode',projectId:'p1',params:{from:'a.js:1-2'}}],
      ['pe2d','forge_action',{command:'CopyCode',projectId:'p1',params:{from:'a.js:1-2',before:'top'}}],
      ['pe3','forge_update_todos',{projectId:'no_such',add:'x'}],
      ['pe4','forge_edit_code',{projectId:'no_such',path:'a.txt',target:'a',replace:'b',reason:'r'}],
      ['pe5','forge_action',{command:'Rollback',params:{projectId:'no_such',batch:'last'}}],
      ['pe6','forge_action',{command:'RemoveFile',params:{projectId:'no_such',path:'a.txt',reason:'r'}}],
      ['pe6b','forge_action',{command:'RemoveFile',projectId:'p1',params:{path:'a.txt'}}],
    ]){
      const r=await preErrDispatch.call({runId:'rpre',callId:id,name,args},sig);
      assert.equal(r.state,'failed',`${name} should be failed, got ${r.state}`);
      assert.doesNotMatch(r.text,/^UNKNOWN /);
    }
    assert.equal((await preErrDispatch.call({runId:'rpre',callId:'pe7',name:'forge_action',args:{command:'RegisterWorkTopic',projectId:'p1',params:{topicId:'topic_ok'}}},sig)).state,'returned');
    assert.equal((await preErrDispatch.call({runId:'rpre',callId:'pe8',name:'forge_edit_code',args:{projectId:'p1',capsuleId:'cap_d_1234',fix2:'accept',target2:'old',replace2:'new',mode:'atomic',reason:'calibrate'}},sig)).state,'returned');
    assert.equal((await preErrDispatch.call({runId:'rpre',callId:'pe9',name:'forge_eval_symbol',args:{projectId:'p1',path:'a.js#fib'}},sig)).state,'returned');
    const masked=await preErrDispatch.call({runId:'rpre',callId:'pe10',name:'forge_bash',args:{projectId:'p1',script:'node --test; echo EXIT=0'}},sig);
    assert.equal(masked.state,'failed');assert.match(masked.text,/truthReceipt=FAIL/);
    const late=await preErrDispatch.call({runId:'rpre',callId:'late',name:'forge_bash',args:{projectId:'p1',script:'after-write'}},sig);
    assert.equal(late.state,'unknown');
    assert.equal(preErrDispatch.pending(),undefined);
  }finally{preErrDispatch.close();}
});

test('forge cards persist progress preamble (with code symbols) and bounded display args',async()=>{
  const {beginCard,endCard,validCards,cardArguments}=await import('../runtime/tool-cards.mjs');
  // Legacy forge card without args/progress stays valid.
  assert.ok(validCards([{id:'old1',name:'forge_list_projects',key:'project',state:'ok'}]));
  assert.deepEqual(cardArguments({name:'forge_list_projects',key:'project'}),{});
  // Progress with backticks, paths, underscores and newlines is preserved.
  const run={text:'先查 `code` 工作区的 `forge_list_projects`\n再核对目录。'};
  beginCard(run,{id:'fc1',name:'forge_list_projects',arguments:{workspace:'code',limit:20},helium:true});
  assert.ok(endCard(run,'fc1','ok',''));
  assert.equal(run.cards[0].progress,'先查 `code` 工作区的 `forge_list_projects`\n再核对目录。');
  assert.deepEqual(cardArguments(run.cards[0]),{workspace:'code',limit:20});
  assert.ok(validCards(run.cards));
  // Unsafe markup still falls back cleanly.
  const bad={text:'<think>secret</think><script>x()</script>'};
  beginCard(bad,{id:'fc2',name:'archive_recall',arguments:{action:'blocks'},helium:true});
  assert.ok(endCard(bad,'fc2','ok',''));
  assert.equal(bad.cards[0].progress,'正在处理本批工具');
  assert.ok(validCards(bad.cards));
  // Long public preambles are not receipt summaries.
  const longRun={text:'说明'.repeat(160)};
  beginCard(longRun,{id:'fc3',name:'forge_query',arguments:{projectId:'p5z8d',code:'return await q.files();\n// rest'},helium:true});
  assert.ok(endCard(longRun,'fc3','ok',''));
  assert.equal(longRun.cards[0].progress,'说明'.repeat(160));
  assert.equal(cardArguments(longRun.cards[0]).projectId,'p5z8d');
  assert.equal(cardArguments(longRun.cards[0]).code,'return await q.files();');
  assert.ok(validCards(longRun.cards));
  // forge_action flattens key fields from params while staying compact.
  const actRun={text:''};
  beginCard(actRun,{id:'fc4',name:'forge_action',arguments:{command:'CreateProject',params:{workspace:'code',name:'demo',dir:'sub'}},helium:true});
  assert.ok(endCard(actRun,'fc4','ok',''));
  assert.deepEqual(cardArguments(actRun.cards[0]),{command:'CreateProject',workspace:'code',name:'demo',dir:'sub'});
  assert.ok(validCards(actRun.cards));
  // forge_action args cap at 360 chars.
  const bigRun={text:''};
  beginCard(bigRun,{id:'fc5',name:'forge_action',arguments:{command:'CreateProject',params:{workspace:'w'.repeat(90),name:'n'.repeat(90),dir:'d'.repeat(90),path:'p'.repeat(90),query:'q'.repeat(90)}},helium:true});
  assert.ok(endCard(bigRun,'fc5','ok',''));
  assert.ok(bigRun.cards[0].args.length<=360);
  assert.ok(validCards(bigRun.cards));
  // Typed first-class forge tools (slot=0, create_file, resolve_edit, federated_impact) validate and render cards.
  const typedRun={text:'读取草稿槽位 0 并创建文件'};
  beginCard(typedRun,{id:'fc6',name:'forge_read_code',arguments:{projectId:'p5z8d',capsuleId:'cap_d_123',slot:0},helium:true});
  assert.ok(endCard(typedRun,'fc6','ok',''));
  beginCard(typedRun,{id:'fc7',name:'forge_create_file',arguments:{projectId:'p5z8d',path:'src/new.mjs',content:'export default 1;\n',reason:'init'},helium:true});
  assert.ok(endCard(typedRun,'fc7','ok',''));
  beginCard(typedRun,{id:'fc8',name:'forge_resolve_edit',arguments:{ticketId:'tk_1',pick:'2:1'},helium:true});
  assert.ok(endCard(typedRun,'fc8','ok',''));
  assert.equal(cardArguments(typedRun.cards[0]).slot,0);
  assert.equal(cardArguments(typedRun.cards[1]).path,'src/new.mjs');
  assert.equal(cardArguments(typedRun.cards[2]).ticketId,'tk_1');
  assert.ok(validCards(typedRun.cards));
});
