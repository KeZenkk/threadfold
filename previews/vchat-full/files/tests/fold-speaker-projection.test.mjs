import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createMainChatPreview} from '../modules/renderer/mainChatPreview.js';
import {createMessageSkeleton} from '../modules/renderer/domBuilder.js';
const agent={type:'agent',name:'新显示名',id:'_Agent_001'};
function scene(t) {
  const dom=new JSDOM('<main></main><textarea></textarea>');
  t.after(()=>dom.window.close());
  const document=dom.window.document;
  const root=document.querySelector('main');
  const render=m=>root.appendChild(createMessageSkeleton(m,{},agent,{document}).messageItem);
  return {document,root,render};
}
test('old assistant ID fallback is display only, local to same single agent; no invented time',t=>{
  const {render}=scene(t);
  const row=Object.freeze({id:'a1',role:'assistant',name:agent.id,agentId:agent.id,topicId:'default',content:'ok',updatedAt:321});
  const old=render(row);assert.equal(old.querySelector('.sender-name').textContent,agent.name);assert(!old.querySelector('.message-timestamp'));
  assert.equal(row.name,agent.id);assert.equal(old.dataset.agentId,agent.id);
  for(const patch of [{name:'旧署名'},{name:'other',agentId:'other'},{isGroupMessage:true},{role:'user'},{timestamp:123}]){
    const m={...row,...patch};assert.equal(render(m).querySelector('.sender-name').textContent,m.name);
  }
});
test('thinking preview adopts the admitted Fold answer stamp without recreating the bubble',t=>{
  const {document,root,render}=scene(t);const preview=createMainChatPreview({root,render,selected:()=>agent,input:document.querySelector('textarea'),history:()=>[],update(){}});
  preview.begin({id:'question'});const node=root.firstChild;
  const msg={id:'run',name:'当时署名',agentId:agent.id,timestamp:1735689660001};
  preview.start({id:'run',questionId:'question',questionAgeMs:11,foldStamp:{name:msg.name,at:msg.timestamp}},msg);
  assert.equal(root.firstChild,node);assert.equal(node.dataset.messageId,msg.id);
  assert.equal(node.dataset.timestamp,String(msg.timestamp));assert.equal(node.querySelector('.sender-name').textContent,msg.name);
});
