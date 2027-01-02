import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createMessageSkeleton,formatMessageTimestamp} from '../modules/renderer/domBuilder.js';
import {createMainChatPreview} from '../modules/renderer/mainChatPreview.js';
import * as floors from '../modules/renderer/floorProjection.js';
import {createMessageContextMenu} from '../modules/renderer/messageContextMenu.js';
const agent={type:'agent',id:'a',name:'Helium'};
const user={id:'u',role:'user',content:'海盐七号'};
function scene(t){
    const dom=new JSDOM('<main></main><textarea>草稿</textarea>');
    t.after(()=>dom.window.close());
    const doc=dom.window.document,root=doc.querySelector('main');
    const render=m=>root.append(createMessageSkeleton(m,{},agent,{document:doc}).messageItem)||root.lastChild;
    return {doc,root,render};
}
test('single assistant has a timestamp on first paint and adopts the actual start minute in place',t=>{
    const {root,render}=scene(t);
    const preview=createMainChatPreview({root,render,selected:()=>agent,update(){}});
    preview.begin(user);
    const node=root.firstChild,stamp=node.querySelector('.message-timestamp');
    assert.equal(stamp?.textContent,formatMessageTimestamp(Number(node.dataset.timestamp)));
    const at=1700000000000;
    preview.start({id:'r',questionId:user.id,questionAgeMs:8,foldStamp:{name:'新署名',at}}, {id:'r',name:'新署名',timestamp:at});
    assert.equal(node.querySelector('.message-timestamp'),stamp);
    assert.equal(stamp.textContent,formatMessageTimestamp(at));
    assert.equal(node.querySelector('.sender-name').textContent,'新署名');
    assert.equal(node.querySelectorAll('.message-timestamp').length,1);
    assert.equal(render({role:'assistant',id:'old'}).querySelector('.message-timestamp'),null);
    assert.equal(render({role:'assistant',id:'group',isGroupMessage:true,isThinking:true,timestamp:at}).querySelector('.message-timestamp'),null);
});
test('provisional floor never counts as a committed ID, respects ignored entries and yields to final projection',t=>{
    const {root,render}=scene(t);
    const reply={role:'assistant',isThinking:true,timestamp:123,id:'next'};
    const item=render(reply),sender=item.querySelector('.sender-name');
    const history=[user,{role:'assistant',id:'empty',content:''},reply];
    const map=floors.computeFloorMap(history);
    floors.previewAssistantFloor(item,reply,map);
    assert.equal(sender.dataset.vcpPendingFloor,'2');
    floors.projectFloorNumbers(root,history);
    assert.equal(sender.dataset.vcpPendingFloor,'2');
    assert.equal(map.has('next'),false);
    assert.equal(sender.hasAttribute(floors.MESSAGE_FLOOR_ATTR),false);
    floors.projectFloorNumbers(root,[user,{...user,id:'extra'},{...reply,isThinking:false,content:'答'}]);
    assert.equal(sender.dataset.vcpMessageFloor,'3');
    assert.equal(sender.dataset.vcpPendingFloor,undefined);
    for(const variant of [{isGroupMessage:true},{isThinking:false},{role:'user'}]){
        const msg={...reply,...variant};const other=render(msg);floors.previewAssistantFloor(other,msg,map);
        assert.equal(other.querySelector('.sender-name').dataset.vcpPendingFloor,undefined);
    }
});
function menuScene(t){
    const {doc,root,render}=scene(t);const target=render(user),win=doc.defaultView;
    target.querySelector('.md-content').textContent=user.content;
    const notices=[],writes=[];const ref=v=>({get:()=>v});
    Object.defineProperty(win.navigator,'clipboard',{value:{writeText:async s=>{writes.push(s);throw new win.DOMException('denied','NotAllowedError')}}});
    const menu=createMessageContextMenu();
    menu.initializeContextMenu({chatMessagesDiv:root,currentChatHistoryRef:ref([user]),currentSelectedItemRef:ref(agent),currentTopicIdRef:ref('default'),uiHelper:{showToastNotification:(_,kind)=>notices.push(kind)},electronAPI:{}},{});
    t.after(()=>menu.dispose());
    let handler;
    const original=win.EventTarget.prototype.addEventListener;
    win.EventTarget.prototype.addEventListener=function(type,fn,...args){if(type==='click'&&this.textContent?.trim()==='复制文本')handler=fn;return original.call(this,type,fn,...args)};
    menu.showContextMenu(new win.MouseEvent('contextmenu'),target,user);
    const button=doc.querySelector('#chatContextMenu .fa-copy').parentElement;
    assert.equal(button.textContent.trim(),'复制文本');
    return {win,doc,notices,writes,button,invoke:()=> (handler||button.onclick).call(button,{isTrusted:true,currentTarget:button})};
}
test('trusted copy sets plain text only, leaves no listener, no selection or draft change',async t=>{
    const {win,doc,writes,notices,invoke}=menuScene(t);const data=[];
    function dispatch(){const e=new win.Event('copy',{cancelable:true,bubbles:true});e.clipboardData={setData:(...args)=>data.push(args)};doc.dispatchEvent(e);return e.defaultPrevented}
    doc.execCommand=cmd=>{assert.equal(cmd,'copy');return dispatch()};
    await invoke();assert.deepEqual(notices,['success']);assert.deepEqual(writes,[]);
    assert.equal(dispatch(),false);assert.deepEqual(data,[['text/plain',user.content]]);
    assert.equal(doc.querySelector('textarea').value,'草稿');
});
test('script click cannot initiate a clipboard write',async t=>{
    const {doc,button,notices,writes}=menuScene(t);let calls=0;
    doc.execCommand=()=>{calls++;return true};button.click();await Promise.resolve();
    assert.deepEqual(notices,[]);assert.deepEqual(writes,[]);assert.equal(calls,0);
});
test('no copy event is not success, rejected fallback is surfaced and listener is removed',async t=>{
    const {win,doc,writes,notices,invoke}=menuScene(t);doc.execCommand=()=>true;
    await invoke();assert.deepEqual(notices,['error']);assert.deepEqual(writes,[user.content]);
    const e=new win.Event('copy',{cancelable:true});doc.dispatchEvent(e);assert(!e.defaultPrevented);
});

test('message actions keep single-image copy and trace, with a plain retry label',async t=>{
    const {doc,root,render}=scene(t),win=doc.defaultView;
    const msg={id:'failed',role:'assistant',content:'partial',finishReason:'failed',assistantSegments:[{tool_calls:[{id:'c'}]}]};
    const node=render(msg),menu=createMessageContextMenu(),ref=v=>({get:()=>v});
    const entries=new Map(),before=globalThis.window;
    win.VCPContributions={commands:{get:id=>id==='sidepane.open-trajectory'||entries.get(id),register:c=>entries.set(c.id,c),list:match=>[...entries.values()].filter(match)}};
    try {
        globalThis.window=win;
        (await import('../modules/messageImage/renderer/index.js')).install({});
    } finally { if(before===undefined)delete globalThis.window;else globalThis.window=before; }
    menu.initializeContextMenu({chatMessagesDiv:root,currentChatHistoryRef:ref([msg]),currentSelectedItemRef:ref(agent),currentTopicIdRef:ref('default'),electronAPI:{}},{});
    t.after(()=>menu.dispose());
    menu.showContextMenu(new win.MouseEvent('contextmenu'),node,msg);
    const panel=doc.querySelector('#chatContextMenu');
    const labels=[...panel.querySelectorAll('[role=menuitem]')].map(x=>x.textContent.trim());
    for (const name of ['复制为图片','重新回复','调用轨迹','删除消息']) assert.ok(labels.includes(name),name);
    assert.doesNotMatch(panel.textContent,/多选拼图|阅读模式|重跑/);
    assert.equal(panel.querySelector('.regenerate-text').title,'');
    doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    assert.equal(panel.isConnected,false);
});

test('retired middle-click sector stays empty; other directions keep their action',async t=>{
    const {doc,root,render}=scene(t),win=doc.defaultView;
    const {createMiddleClickHandler}=await import('../modules/renderer/middleClickHandler.js');
    const handler=createMiddleClickHandler();
    handler.initialize({chatMessagesDiv:root,uiHelper:{}},{});
    t.after(()=>handler.dispose());
    handler.startAdvancedMiddleClickTimer({clientX:300,clientY:300},render(user),user,{middleClickAdvancedDelay:1});
    await new Promise(r=>setTimeout(r,35));
    const grid=doc.querySelector('#middleClickGrid');assert.ok(grid);
    grid.getBoundingClientRect=()=>({left:176,top:176,width:248,height:248});
    const expected=['','delete','forward','regenerate','readAloud','edit','copy','createBranch'];
    for(const [i,key] of expected.entries()){
        const angle=i*Math.PI/4;
        doc.dispatchEvent(new win.MouseEvent('mousemove',{clientX:300+98*Math.cos(angle),clientY:300+98*Math.sin(angle)}));
        assert.equal(handler.getMiddleClickState().currentSelection,key);
    }
});
