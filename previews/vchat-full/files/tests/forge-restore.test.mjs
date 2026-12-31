import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {JSDOM} from 'jsdom';
import {createPlanNodeView} from '../modules/ui-system/side-pane/plan-detail/node-view.js';
const hash='a'.repeat(64),target='b'.repeat(64),file='src/app.js';
const node={id:7,project_id:'P',file_path:file,before_hash:target,after_hash:hash,op:'edit'};
const before={exists:true,text:'old'},after={exists:true,text:'new'};
const detail={node,before,after};
const files=[{filePath:file,op:'rollback',beforeHash:hash,afterHash:target}];
const preview={status:'dryRun',conflicts:[],file,mode:'before',changes:files,expectedHash:hash};
const ok=data=>({success:true,data});
const tick=()=>new Promise(r=>setImmediate(r));
async function side(t,reply,plan=preview,data=detail){
    const dom=new JSDOM('<body></body>');t.after(()=>dom.window.close());
    const doc=dom.window.document,h=(tag,cl='',text='')=>{const e=doc.createElement(tag);e.className=cl;e.textContent=text;return e;};
    const calls=[],messages=[],writes=[];
    const api={projectForgeGetNode:()=>ok(data),projectForgeRevertFile:p=>{calls.push(p);return p.dryRun?ok(plan):typeof reply==='function'?reply():ok(reply);}};
    const ui=createPlanNodeView({doc,api,h,icon:()=>h('span'),toast:(...m)=>messages.push(m),projectId:'P',nodeId:7,onReverted:r=>writes.push(r)});
    doc.body.appendChild(ui.element);await ui.load();const get=s=>doc.querySelector('.side-plan-'+s);
    get('signature').value='Test';get('revert-before').click();await tick();return {get,calls,messages,writes,ui};
}
for (const receipt of [{status:'planningRejected'},{status:'syntaxRejected',batchId:22},{status:'unknown'},{},{status:'ok'},{status:'ok',batchId:0},{status:'conflict'},{status:'noop'}]) {
    test('sidebar never announces an unconfirmed write: '+JSON.stringify(receipt),async t=>{
        const s=await side(t,receipt);s.get('revert-ok').click();await tick();
        assert.equal(s.calls.length,2);assert.equal(s.writes.length,0);assert.ok(s.messages.length);
        assert.ok(!s.messages.some(([text,type])=>type==='success'||text.includes('undefined')));
    });
}
test('IPC rejects mistyped or absent mode before trying the service',async t=>{
    const bridge=createRequire(import.meta.url)('../modules/ipc/projectForgeHandlers.js');
    const handlers=new Map();bridge.initialize({appDataRoot:'nonexistent-preview-service',ipcMain:{handle:(n,f)=>handlers.set(n,f),removeHandler:n=>handlers.delete(n)}});t.after(()=>bridge.dispose());
    for(const mode of ['selective','befor',undefined]){
        const result=await handlers.get('project-forge:revert-file')({}, {projectId:'P',nodeId:7,signature:'Test',dryRun:true,mode});
        assert.equal(result.success,false);assert.match(result.error,/模式/);
    }
});

import {restoreFile} from '../modules/ui-system/forge-restore.mjs';
import {committed,snapshot} from '../modules/shared/forge-restore.mjs';
const success={status:'ok',batchId:22,files};
test('sidebar actual impact and exact single-use confirmation; wrong receipt cannot pass',async t=>{
    const s=await side(t,success);const body=s.get('revert-confirm').textContent;
    assert.match(body,/整份文件/);assert.match(body,/− 1 {2}new/);assert.match(body,/\+ 1 {2}old/);
    const button=s.get('revert-ok');button.click();button.click();await tick();
    assert.equal(s.calls.length,2);assert.equal(s.writes.length,1);assert.match(s.messages[0][0],/b22/);
    for(const patch of [{filePath:'other'},{op:'delete'},{afterHash:null},{beforeHash:target}]) {
        assert.equal(committed({...success,files:[{...files[0],...patch}]},s.calls[1]),false);
    }
});
test('preview of disk changes is not the original historical comparison; disposal cancels confirmation',async t=>{
    const plan={...preview,expectedHash:'d'.repeat(64),current:{text:'later'},status:'conflict',conflicts:['later'],changes:[{...files[0],beforeHash:'d'.repeat(64)}]};
    const s=await side(t,success,plan);assert.match(s.get('revert-confirm').textContent,/− 1 {2}later/);
    const ok=s.get('revert-ok');s.ui.dispose();ok.click();await tick();assert.equal(s.calls.length,1);
});
test('missing snapshot is not a delete, the other valid version remains available',async t=>{
    const s=await side(t,success,preview,{...detail,before:{exists:false,text:''}});
    assert.equal(s.calls.length,0);assert.equal(s.get('revert-before').disabled,true);assert.equal(s.get('revert-after').disabled,false);
    const absent={exists:false,text:''};
    for(const op of ['create','rollback','edit']) {
        const snap=snapshot({...detail,node:{...node,op,before_hash:null},before:absent},'before');
        assert.equal(!!snap,op!=='edit');
    }
});
test('invalid previews and versionless requests cannot trigger a write',async t=>{
    for (const patch of [{status:'unknown'},{status:'planningRejected'},{expectedHash:undefined},{changes:[]},{file:'wrong'},{mode:'after'},{changes:[{...files[0],afterHash:null}]}]) {
        const s=await side(t,success,{...preview,...patch});assert.equal(s.get('revert-ok'),null);assert.equal(s.calls.length,1);assert.ok(s.messages.length);
    }
});
test('cancel, disconnection and disposed after send: no duplicate writes or stale callback',async t=>{
    const s=await side(t,success);s.get('revert-cancel').click();await tick();assert.equal(s.calls.length,1);
    const fail=await side(t,()=>Promise.reject(Error('offline')));fail.get('revert-ok').click();await tick();
    assert.equal(fail.calls.length,2);assert.equal(fail.writes.length,0);assert.match(fail.messages[0][0],/未确认/);
    const late=Promise.withResolvers(),u=await side(t,()=>late.promise);u.get('revert-ok').click();await tick();u.ui.dispose();late.resolve(ok(success));await tick();assert.equal(u.writes.length,0);assert.equal(u.messages.length,0);
});
test('only drafts in the target file interrupt a confirmation',async()=>{
    for (const changed of [file,'other.js']) {
        let draft,requests=0;
        const result=await restoreFile({api:{projectForgeRevertFile:p=>{requests++;return ok(p.dryRun?preview:success);}},base:{projectId:'P',nodeId:7,mode:'before',signature:'test'},detail,
            isCurrent:()=>true,confirm:()=>{draft=changed;return true;},busyFile:f=>draft===f,notify:()=>{}});
        assert.equal(requests,changed===file?1:2);assert.equal(!!result,changed!==file);
    }
});