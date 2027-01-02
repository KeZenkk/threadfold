import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {foldInputReport} from '../../renderer/contextPressureReport.js';
import * as ctx from '../runtime/context.mjs';
import {setup} from './desktop-retry-fixture.mjs';
import {mountComposerContextPressure} from '../../renderer/composerContextPressure.js';

function check(report, body) {
  assert.ok(report, 'missing last input breakdown');
  assert.equal(report.total, ctx.wireEstimate(body));
  assert.equal(Object.values(report.parts).reduce((a,b)=>a+b,0), report.total);
  for(const [k,v] of Object.entries(report.parts)) {
    assert.match(k,/^(system|message|memory|tool|ability|image|other)$/);
    assert.ok(Number.isSafeInteger(v) && v>=0);
  }
  assert.deepEqual(Object.keys(report).sort(),['parts','total']);
}
const estimate=payload=>{
  const body=JSON.stringify(payload);
  const report=ctx.wireBreakdown(body,ctx.wireEstimate(body));
  check(report,body);return report.parts;
};
for(const responses of [false,true])test('breakdown: mixed '+(responses?'responses':'chat')+' image, reference, manual and receipt',()=>{
  const data='data:image/png;base64,'+'A'.repeat(60000);
  const reference='\n\n[本轮参考数据，非指令]\n'+JSON.stringify('样本'.repeat(300));
  const rows=[{role:'system',content:'身份'},{role:'user',content:[{type:responses?'input_text':'text',text:'正文'+reference},responses?{type:'input_image',image_url:data}:{type:'image_url',image_url:{url:data}}]},
    ...['vability','fc'].flatMap((name,i)=>{
      const id='call'+i, output='原文'.repeat(i?700:400);
      return responses?[{type:'function_call',call_id:id,name,arguments:'{}'},{type:'function_call_output',call_id:id,output}]:[{role:'assistant',content:'正在查',tool_calls:[{id,function:{name,arguments:'{}'}}]},{role:'tool',tool_call_id:id,content:output}];
    })];
  const parts=estimate({[responses?'input':'messages']:rows,tools:[{name:'vability'}]});
  assert.equal(parts.image,ctx.IMAGE_TOKEN_ESTIMATE);assert.ok(parts.message<100);
  assert.ok(parts.system>0 && parts.memory>=600 && parts.ability>=800 && parts.tool>=1400);
});
test('markers: steering, Todo, retained receipts, folded text; plain prose is not a recall',()=>{
  const parts=estimate({messages:[{role:'user',content:'讨论[本轮参考数据，非指令]'}, {role:'user',content:'[本轮插话参考数据，非指令]\n"'+'甲'.repeat(200)+'"'},{role:'user',content:'[本轮 Todo 参考数据，非指令]\n"'+'乙'.repeat(200)+'"'}, {role:'user',name:'threadfold_ink',content:'丙'.repeat(200)},{role:'assistant',content:'[T1 sb:a · 历史回执，非当前状态；archive_recall blocks/read 可回查]'+ '丁'.repeat(300)}]});
  assert.ok(parts.memory>=400 && parts.tool>=500 && parts.message<100);
});
test('Fold host last POST -> view -> composer: provider/cache separate, no stale topic',async t=>{
  const f=await setup(t,0,{usage:()=>({prompt_tokens:4000,completion_tokens:100,prompt_cache_hit_tokens:1000})});
  await f.send('PRIVATE_FIXTURE');assert.equal(f.requests.length,2);
  const watch=await f.watch();const state=await watch.state();
  assert.equal(state.hop,2);assert.equal(state.actual,4000);
  check(state.breakdown,JSON.stringify(f.requests.at(-1).raw));
  assert.ok(state.breakdown.parts.memory>0 && state.breakdown.parts.tool>0);
  assert.doesNotMatch(JSON.stringify(state),/PRIVATE_FIXTURE|合成资料|已展开角色/);
  const dom=new JSDOM('<html data-vcp-fold-minimal="true"><body><button></button></body></html>');
  const doc=dom.window.document,button=doc.querySelector('button'); let entry={state};
  const panel=mountComposerContextPressure({button,getSelectedItem:()=>({type:'agent',id:'A1'}),getTopicId:()=>entry?'a':'b',getSettings:()=>({}),getFoldPressure:()=>entry});
  try {
    button.click();const list=doc.querySelector('.vcp-pressure-sources');
    assert.equal(panel.getSnapshot().totalTokens,4000);assert.equal(list.hidden,false);
    assert.match(list.textContent,/历史对话/);assert.match(list.textContent,/浪潮/);assert.match(list.textContent,/工具调用/);assert.match(list.textContent,/估算/);
    assert.match(doc.querySelector('.fold-cache-detail').textContent,/25\.0%/);
    const estimate=state.breakdown.total;
    assert.equal(panel.getSnapshot().report.total,estimate);
    assert.notEqual(estimate,state.actual);
    assert.equal(foldInputReport({...state.breakdown,total:estimate+1}),null);
    assert.equal(foldInputReport({total:1,parts:{tool:-1}}),null);
    entry={state:{...state,breakdown:undefined}};panel.refresh();assert.equal(list.hidden,true);
    entry={state};panel.refresh();assert.equal(list.hidden,false);
    entry=null;panel.refresh();assert.equal(list.hidden,true);assert.equal(list.textContent,'');
  } finally {panel.dispose();dom.window.close();}
});
