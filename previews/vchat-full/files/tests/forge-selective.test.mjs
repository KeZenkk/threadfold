import test from 'node:test';
import assert from 'node:assert/strict';
import {undoText} from '../modules/fold/native/forge-undo-text.mjs';
const run=(...xs)=>undoText(...xs.map(x=>Buffer.from(x))).toString();
test('undo two disjoint edits and keep subsequent changes including adjacent lines and both ends',()=>{
    assert.equal(run('a\nk\nb\nz','A\nk\nB\nz','pre\nA\nK\nB\nZ\nend'),'pre\na\nK\nb\nZ\nend');
    assert.equal(run('a\nb','A\nb','A\nnew\nb'),'a\nnew\nb');
    assert.equal(run('a\nb','A\nb','a\nb\nextra'),'a\nb\nextra');
});
test('undo inserted and deleted lines; adjacent later insertion at the same gap is ambiguous',()=>{
    assert.equal(run('head\ntail','head\nadded\ntail','head\nadded\ntail\nx'),'head\ntail\nx');
    assert.equal(run('a\nback\nb','a\nb','a\nb\nz'),'a\nback\nb\nz');
    assert.throws(()=>run('a\nback\nb','a\nb','a\nother\nb'),/冲突|重叠|定位/);
});
test('never patch 10 -> 20 -> 25 as 15, guess a duplicate, or apply a partial inverse',()=>{
    for(const x of [['limit=10','limit=20','limit=25'],['x\nz','a\nz','a\na\nz'],['x\ny\nz','a\ny\nb','a\ny\nchanged']]) assert.throws(()=>run(...x),/冲突|重叠|定位/);
});
test('preserve current UTF-8 BOM, EOL, final newline, Unicode, reject invalid bytes',()=>{
    assert.equal(run('甲\n乙','丙\n乙','\ufeff丙\r\n丁💡\r\n'),'\ufeff甲\r\n丁💡\r\n');
    assert.throws(()=>run('a','b','\0'),/二进制/);
    assert.throws(()=>run('a','b',Buffer.from([0xff])),/UTF/);
});
test('sparse changes in long files; no quadratic full matrix',()=>{
    const text=Array.from({length:10000},(_,i)=>`row:${i};`).join('\n');
    const after=text.replace('row:657;','一行');
    assert.equal(run(text,after,after+'\n尾行'),text+'\n尾行');
});

test('do not duplicate a line later restored at a touching boundary',()=>{
    for(const x of [['x\ny\nz','x\nz','x\ny\nZ'],['x\ny\nz','x\nz','X\ny\nz'],['x\nA\nz','x\nB\nz','x\nA\nB\nz']])assert.throws(()=>run(...x),/重叠|定位/);
    assert.equal(run('x\ny\nz','x\nz','x\nZ'),'x\ny\nZ');
});
test('do not duplicate deleted code reintroduced elsewhere',()=>{
    assert.throws(()=>run('head\ncall();\ntail','head\ntail','head\ntail\ncall();'),/重叠|定位/);
    assert.throws(()=>run('a\nx\ny\nb','a\nb','a\nb\nz\nx\ny'),/重叠|定位/);
    assert.equal(run('a\nx\nb\nx','a\nb\nx','a\nb\nx\nz'),'a\nx\nb\nx\nz');
});
test('all nonempty pairs of disjoint changes across eight distinct lines',()=>{
    const lines=(m,e)=>Buffer.from(Array.from({length:8},(_,i)=>((m>>i&1)?'ai':(e>>i&1)?'me':'src')+i).join('\r\n'));
    let count=0;
    for(let mask=1;mask<256;mask++)for(let extra=1;extra<256;extra++){
        if(mask&extra)continue;
        assert.deepEqual(undoText(lines(0,0),lines(mask,0),lines(mask,extra)),lines(0,extra));count++;
    }
    assert.equal(count,6050);
});
import {JSDOM} from 'jsdom';
import {readFileSync} from 'node:fs';
import {runInContext} from 'node:vm';
import * as restoreUI from '../modules/ui-system/forge-restore.mjs';
import {createPlanNodeView} from '../modules/ui-system/side-pane/plan-detail/node-view.js';
const tick=()=>new Promise(r=>setImmediate(r));
const ok=data=>({success:true,data});
const a='a'.repeat(64),b='b'.repeat(64),expectedHash='c'.repeat(64),targetHash='d'.repeat(64),file='demo.js';
const detail={node:{project_id:'P',id:7,file_path:file,op:'edit',before_hash:a,after_hash:b},before:{exists:true,text:'old'},after:{exists:true,text:'new'}};
function simulate(){
    const calls=[],projects=[{id:'P',name:'sample',rootInfo:{writable:true}}];let legacy=0;
    const api={projectForgeGetNode:()=>ok(detail),projectForgeRevertFile:()=>{legacy++;throw Error('legacy');},
        projectForgeListProjects:()=>ok(projects),projectForgeGetProject:()=>ok({project:projects[0],timeline:[],files:[],todos:[],contributors:[]}),
        projectForgeGetHome:()=>ok(null),gitListWorkspaces:()=>ok({workspaces:[]}),onProjectForgeChanged:()=>{},
        projectForgeUndoEdit:p=>{calls.push(p);const batchId=22,mode=restoreUI.UNDO,requestId='ticket';
            const f={filePath:file,beforeHash:expectedHash,afterHash:targetHash,op:'edit'};
            return ok(p.dryRun?{status:'dryRun',mode,file,requestId,sourceBefore:a,sourceAfter:b,expectedHash,targetHash,changes:[f],conflicts:[],current:{text:'new\nkeep'},candidate:{text:'old\nkeep'}}:{status:'ok',mode,requestId,files:[f],batchId});}};
    return {api,calls,verify:()=>{assert.equal(legacy,0);assert.equal(calls.length,2);assert.equal(calls[1].targetHash,targetHash);assert.equal(calls[1].force,false);}};
}
test('sidebar button previews an inverse and commits only with confirmation',async t=>{
    const {api,calls,verify}=simulate(),dom=new JSDOM('<body></body>');t.after(()=>dom.window.close());
    const doc=dom.window.document,h=(tag,cl='',text='')=>{const e=doc.createElement(tag);e.className=cl;e.textContent=text;return e;};
    const done=[],ui=createPlanNodeView({doc,api,h,icon:()=>h('span'),toast:()=>{},projectId:'P',nodeId:7,onReverted:r=>done.push(r)});
    doc.body.append(ui.element);await ui.load();const get=s=>doc.querySelector('.side-plan-'+s);
    get('signature').value='Test';get('undo-edit').click();await tick();assert.equal(calls.length,1);
    assert.match(get('revert-confirm').textContent,/只撤销.*n7/);assert.match(get('revert-confirm').textContent,/保留/);
    get('revert-ok').click();await tick();verify();assert.equal(done.length,1);ui.dispose();
});
test('workbench uses same two-phase command, never calls whole-file restore',async t=>{
    const read=f=>readFileSync(new URL('../ProjectForgemodules/projectforge'+f,import.meta.url),'utf8');
    const {api,calls,verify}=simulate(),dom=new JSDOM(read('.html'),{url:'https://bench.invalid',runScripts:'outside-only',pretendToBeVisual:true});
    const w=dom.window,$=id=>w.document.getElementById(id);t.after(()=>w.close());
    const ready=Promise.withResolvers();w.utilityAPI={...api,windowReady:ready.resolve};w.restore=restoreUI;w.record=detail;
    const run=code=>runInContext(code,dom.getInternalVMContext());
    for(const f of ['-render','-plan','-scroll','','-blueprint','-sidetabs','-git','-source'])run(read(f+'.js'));
    await ready.promise;await w.selectProject('P');$('signature-input').value='Test';
    run('restoreUI=window.restore;');w.loadForgeEditor=async()=>{};w.createDiffMergeView=()=>({});
    await w.openNode(7);assert.equal($('node-modal').hidden,false);assert.equal($('undo-edit-btn').hidden,false);
    assert.equal($('undo-edit-btn').disabled,false);$('undo-edit-btn').click();await tick();
    assert.equal(calls.length,1);assert.equal($('confirm-modal').hidden,false);assert.match($('confirm-title').textContent,/只撤销/);
    $('confirm-ok').click();await tick();verify();assert.equal(run('state.currentNode'),null);
});
test('unavailable selective route cannot fall through to the legacy endpoint',async()=>{
    let called=false;const errors=[];
    await restoreUI.restoreFile({api:{projectForgeRevertFile:()=>{called=true;}},detail,base:{mode:restoreUI.UNDO,nodeId:7,projectId:'P',signature:'Test'},isCurrent:()=>true,notify:m=>errors.push(m)});
    assert.equal(called,false);assert.match(errors[0],/不支持/);
});
