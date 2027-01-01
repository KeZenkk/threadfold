import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createDispatch} from '../native/forge-dispatch.mjs';

async function session(t,invoke){
  const dir=await mkdtemp(join(tmpdir(),'tf-evidence-'));
  const d=createDispatch({dir,agent:'review',autoApprove:true,snapshotTransitions:true,invoke});
  t.after(async()=>{d.close();await rm(dir,{recursive:true,force:true,maxRetries:3});});
  let id=0;
  return (name,args)=>d.call({name:'forge_'+name,args:{projectId:'p1',...args},runId:'run',callId:'c'+ ++id},new AbortController().signal);
}

test('doing evidence uses actual state and saved title, not format or update timestamp',async t=>{
  let reads=0, status='pending';
  const call=await session(t,async ({command})=>{
    if(command==='GetProject')reads++;else status='doing';
    return {content:[{type:'text',text:'OK'}],details:{command,project:{id:'p1'},todos:[{id:9,seq:1,status,project_id:'p1',title:'保存的标题'}]}};
  });
  assert.deepEqual((await call('update_todos',{doing:'#1'})).entered,{seq:1,title:'保存的标题'});
  assert.equal((await call('update_todos',{doing:'1'})).entered,undefined);
  assert.equal(reads,2);
});

test('no invented transition on missing evidence, foreign rows, renumbering or multi-select',async t=>{
  let variant;
  const call=await session(t,async ({command})=>{
    const pre=command==='GetProject';
    const row={id:5,seq:1,status:pre?'pending':'doing',project_id:'p1',title:'T'};
    if(pre&&variant==='foreign')row.project_id='p2';
    if(!pre&&variant==='replaced')row.id=6;
    const todos=pre&&variant==='missing'?[]:[row];
    return {content:[{type:'text',text:'OK'}],details:{command,project:{id:'p1'},todos}};
  });
  for(variant of ['missing','foreign','replaced','multiple']){
    const result=await call('update_todos',{doing:variant==='multiple'?'1,2':'1'});
    assert.equal(result.state,'returned');assert.equal(result.entered,undefined,variant);
  }
});

test('reject missing inputs before invoking; keep legal aliases and after:0',async t=>{
  const seen=[];
  const call=await session(t,async r=>{seen.push(r);return {content:'ok',details:{command:r.command}};});
  for(const [name,args] of [['remove_file',{path:'x',reason:'  '}],['copy_code',{from:'a:1-2',reason:'copy'}],['eval_symbol',{path:'a.js'}]]){
    const result=await call(name,args);assert.equal(result.state,'failed');
  }
  assert.equal(seen.length,0);
  assert.equal((await call('copy_code',{from:'a:1-2',reason:'copy',after:0})).state,'returned');
  assert.equal((await call('remove_file',{path:'x',reason:'clean'})).state,'returned');
  assert.equal((await call('eval_symbol',{path:'a.js',symbol:'answer'})).state,'returned');
  assert.equal(seen.length,3);
});

test('only typed Bash workdir rejections are definitive; no error message guessing',async t=>{
  let error;
  const call=await session(t,async()=>{throw error;});
  const bash=()=>call('bash',{script:'pwd',workdir:'missing'});
  error=Object.assign(Error('unavailable'),{code:'BASH_WORKDIR_NOT_FOUND'});
  assert.equal((await bash()).state,'failed');
  error.pfCode='PF_DISPATCHED_ERROR';assert.equal((await bash()).state,'unknown');
  error=Error('RemoveFile 需要 reason');
  assert.equal((await call('remove_file',{path:'x',reason:'clean'})).state,'unknown');
  error=Object.assign(Error('uncertain'),{code:'OUTCOME_UNKNOWN',pfCode:'PF_PREFLIGHT_ERROR'});
  assert.equal((await bash()).state,'unknown');
});
