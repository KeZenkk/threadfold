import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInContext} from 'node:vm';
import {JSDOM} from 'jsdom';
import {openWorkplan} from '../modules/fold/native/forge-workplan.mjs';
const read = file => readFileSync(new URL('../ProjectForgemodules/projectforge'+file, import.meta.url),'utf8');
const ok = data => ({success:true,data});
const pause = (ms=0) => new Promise(r=>setTimeout(r,ms));
const projects = ['A','B','C'].map(id=>({id,name:'工程'+id,workspace_alias:id,status:id==='B'?'review':'active',rootInfo:{writable:true,vchatWorkspaceId:'ws'+id}}));
const data = id => ({project:projects.find(p=>p.id===id),todos:[],contributors:[],files:[],timeline:[{id:9,files:[],reason:id}]});
const spaces = projects.slice(0,2).map(({id})=>({id:'ws'+id,alias:id,path:'/test/'+id}));
async function start(t) {
    const dom = new JSDOM(read('.html'),{url:'https://bench.invalid',runScripts:'outside-only',pretendToBeVisual:true});
    const w=dom.window, doc=w.document, errors=[];
    t.after(()=>{w.close();assert.deepEqual(errors,[]);});
    w.addEventListener('error',e=>errors.push(e.message));
    let notify;
    const loaded=Promise.withResolvers();
    const api=w.utilityAPI={projectForgeListProjects:()=>ok(projects),projectForgeGetProject:id=>ok(data(id)),
      projectForgeGetHome:()=>ok({sections:{目标:'原文'},versioned:true,versions:{目标:2}}),
      projectForgeGetBatch:()=>ok({nodes:[]}),onProjectForgeChanged:cb=>{notify=cb;},
      gitListWorkspaces:()=>ok({workspaces:spaces,activeWorkspaceId:'wsA'}),gitStatus:()=>ok({isRepo:false}),
      sourceListFiles:id=>ok({files:[id+'.js']}),windowReady:loaded.resolve};
    const run=js=>runInContext(js,dom.getInternalVMContext());
    for(const f of ['-render','-plan','-scroll','','-blueprint','-sidetabs','-git','-source']) run(read(f+'.js'));
    await loaded.promise;
    const $=id=>doc.getElementById(id);
    return {api,run,$,doc,w,notify,select:id=>w.selectProject(id),tab:name=>w.ProjectForgeSideTabs.switchTo(name)};
}

test('failed or overtaken selection never commits mismatched list/details',async t=>{
    const {api,run,select,doc,$}=await start(t);
    await select('A');
    api.projectForgeGetProject=()=>({success:false,error:'offline'});
    assert.equal(await select('B'),false);
    assert.equal(doc.querySelector('.project-item.active').dataset.id,'A');
    assert.match($('project-header').textContent,/工程A/);
    const slow=Promise.withResolvers();
    api.projectForgeGetProject=id=>id==='B'?slow.promise:ok(data(id));
    const pending=select('B');
    assert.equal(await run("selectProject('A',{keepTab:true})"),false);
    await select('C');slow.resolve(ok(data('B')));await pending;
    assert.equal(run('state.detail.project.id'),'C');
    assert.equal(run('state.currentId'),'C');
});

test('late search, stale errors and detail callbacks never cross project boundaries',async t=>{
    const {api,w,select,$}=await start(t);await select('A');
    const late=Promise.withResolvers();api.projectForgeSearchHistory=()=>late.promise;
    const old=w.runHistorySearch();
    const node=Promise.withResolvers();api.projectForgeGetNode=()=>node.promise;const opening=w.openNode(1);
    await select('B');late.resolve(ok([{id:1,file_path:'from-A'}]));node.resolve(ok({}));await Promise.all([old,opening]);
    assert.doesNotMatch($('history-results').textContent,/from-A/);assert.equal($('node-modal').hidden,true);
    const first=Promise.withResolvers();api.projectForgeSearchHistory=()=>first.promise;
    const last=w.runHistorySearch();api.projectForgeSearchHistory=()=>ok([{id:2,file_path:'latest'}]);await w.runHistorySearch();
    first.resolve({success:false,error:'stale'});await last;assert.match($('history-results').textContent,/latest/);
});

test('review remains stable across notifications and manual refresh',async t=>{
    const {api,notify,doc,w,$,select}=await start(t);await select('A');
    api.projectForgeSearchHistory=()=>ok([{id:2,file_path:'found.js'}]);await w.runHistorySearch();
    w.switchTab('timeline');
    await w.toggleBatch(doc.querySelector('.tl-item'));notify({projectId:'A'});await pause(210);
    assert.ok($('refresh-btn').classList.contains('pf-updated'));
    await w.selectProject('A',{keepTab:true});assert.ok(doc.querySelector('.tl-item.open'));
    assert.match($('history-results').textContent,/found.js/);
});

test('preview hash including null survives conflict confirmation; no version means no write',async t=>{
    const {api,w,run,$,select}=await start(t);await select('A');$('signature-input').value='tester';
    for(const hash of ['a'.repeat(64), null, undefined]) {
        const calls=[];
        w.testRestoreUI=await import('../modules/ui-system/forge-restore.mjs');
        run(`restoreUI=window.testRestoreUI;state.currentNode={node:{id:1,project_id:'A',file_path:'test',op:'edit',before_hash:'b'.repeat(64),after_hash:'a'.repeat(64)},before:{exists:true,text:'old'},after:{exists:true,text:'new'}}`);
        api.projectForgeRevertFile=p=>{calls.push(p);return ok(p.dryRun?{status:'conflict',expectedHash:hash,conflicts:['newer'],file:'test',mode:'before',changes:[{filePath:'test',beforeHash:hash,afterHash:'b'.repeat(64)}]}:{status:'conflict'});};
        const work=w.revertCurrent('before');await pause();
        if(hash!==undefined){assert.equal($('confirm-modal').hidden,false);assert.match($('confirm-body').textContent,/恢复后/);$('confirm-ok').click();}
        await work;
        assert.equal(calls.length,hash===undefined?1:2);
        if(hash!==undefined){assert.equal(calls[1].expectedHash,hash);assert.equal(calls[1].force,true);}
    }
});

test('draft follows its project and revision; rejected save keeps text',async t=>{
    const {api,select,doc,w}=await start(t);await select('A');
    const row=()=>doc.querySelector('[data-key="目标"]');
    row().querySelector('button').click();const input=row().querySelector('textarea');
    input.value='A unsaved';input.dispatchEvent(new w.Event('input'));
    await select('B');assert.equal(row().querySelector('textarea'),null);
    await select('A');assert.equal(row().querySelector('textarea').value,'A unsaved');
    let actual;api.projectForgeUpdateHome=(...args)=>{actual=args;return {success:false,error:'版本冲突'};};
    row().querySelectorAll('button')[1].click();await pause();
    assert.deepEqual(actual,['A','目标','A unsaved',2]);assert.match(row().textContent,/版本冲突/);
    assert.equal(row().querySelector('textarea').value,'A unsaved');
});

test('both workspace tabs follow selected project, do not fall through missing scope or write global preference',async t=>{
    const {w,select,tab,$,api}=await start(t);
    const before=w.localStorage.getItem('vcp-projectforge-git-workspace');
    const ids=[];api.sourceListFiles=id=>{ids.push(id);return ok({files:[]});};
    for(const id of ['A','B','C']) {
        tab('projects');await select(id);
        for(const name of ['git','source']) {tab(name);await pause();assert.equal($(name+'-workspace-select').value,id==='C'?'':'ws'+id);}
    }
    assert.deepEqual(ids,['wsA','wsB']);assert.equal(w.localStorage.getItem('vcp-projectforge-git-workspace'),before);
});

test('home row routes to report instead of nesting an approval button',async t=>{
    const {api,doc,$}=await start(t);let count=0;api.projectForgeAcceptProject=()=>{count++;return ok({});};
    assert.equal(doc.querySelector('#desk-recent button button'),null);
    doc.querySelectorAll('.pf-resume')[1].click();await pause();
    assert.ok($('pane-report').classList.contains('active'));
    doc.querySelector('[data-review-project]').click();$('confirm-cancel').click();await pause();assert.equal(count,0);
    doc.querySelector('[data-review-project]').click();$('confirm-ok').click();await pause();assert.equal(count,1);
});

test('temporary workplan: persistent CAS per section, readonly rejected and projects isolated',async t=>{
    const dir=mkdtempSync(join(tmpdir(),'tf-workplan-'));
    const file=join(dir,'projectforge.db');
    const gui={getProject:id=>id==='C'?{project:{id,rootInfo:{writable:false}}}:data(id)};
    const a=openWorkplan(file,gui),b=openWorkplan(file,gui);
    t.after(()=>{a.close();b.close();rmSync(dir,{recursive:true,force:true});});
    assert.deepEqual((await a.getHome('A')).sections,{});
    assert.equal((await b.updateHome('A','目标','text',0)).versions['目标'],1);
    await assert.rejects(a.updateHome('A','目标','old',0),/修改/);
    await a.updateHome('A','当前工作','now',0);assert.equal(b.summaries(projects)[0].home.current,'now');
    await b.updateHome('A','目标','new',1);await assert.rejects(a.updateHome('A','目标','old',1),/修改/);
    await assert.rejects(a.updateHome('A','目标','x',undefined));await assert.rejects(a.updateHome('A','__proto__','x',0));
    await assert.rejects(a.updateHome('C','目标','x',0),/不可写/);
    assert.deepEqual((await a.getHome('B')).sections,{});
    a.close();b.close();assert.equal((await a.getHome('A')).sections['目标'],'new');
});

const fixtureNode = id => ({id,batch_id:id,file_path:id+'.txt',op:'edit'});
const fixturePage = count => Array.from({length:count},(_,i)=>({id:count+1-i,files:['a'],node_count:1}));

test('graph: failed bulk never fans out, reenter retries, older page extends same graph', async t=>{
    const {api,run,select,w,doc,$}=await start(t);
    api.projectForgeGetProject=id=>ok({...data(id),timeline:fixturePage(100),timelineHasMore:true,timelineBeforeBatch:2});
    await select('A');let singles=0,bulks=0;
    api.projectForgeGetBatch=()=>{singles++;return ok({nodes:[]});};
    api.projectForgeGetBatchBulk=()=>{bulks++;return {success:false,error:'offline'};};
    await w.renderBlueprint();assert.equal(singles,0);assert.equal(bulks,1);
    assert.match($('pane-blueprint').textContent,/offline/);
    assert.equal($('pane-blueprint').dataset.loadedFor,undefined);
    const reads=[];
    api.projectForgeGetBatchBulk=(_,ids)=>{reads.push(ids.length);return ok({byBatch:Object.fromEntries(ids.map(id=>[id,[fixtureNode(id)]]))});};
    await Promise.all([w.renderBlueprint(),w.renderBlueprint()]);
    assert.equal(doc.querySelectorAll('.bp-card').length,100);
    api.projectForgeGetTimeline=()=>ok({timeline:[{id:1,files:[],node_count:1}],timelineBeforeBatch:1,timelineHasMore:false});
    w.switchTab('timeline');
    await w.loadMoreTimeline(doc.querySelector('[data-timeline-more]'));
    await w.renderBlueprint();assert.equal(run('state.detail.timeline.length'),101);
    assert.equal(doc.querySelectorAll('.bp-card').length,101);assert.deepEqual(reads,[100,1]);
});

test('graph: distinguish absent, malformed, mismatched and confirmed empty batches', async t=>{
    const {api,w,select,doc,$}=await start(t);const sizes=[];
    api.projectForgeGetProject=id=>ok({...data(id),timeline:fixturePage(5)});
    await select('A');
    api.projectForgeGetBatchBulk=(_,ids)=>{sizes.push(ids.length);return ok({byBatch:{2:[fixtureNode(2)],3:[],4:[fixtureNode(5)],5:[{...fixtureNode(5),project_id:'B'}]}});};
    await w.renderBlueprint();assert.equal(doc.querySelectorAll('.bp-card').length,1);
    assert.match($('pane-blueprint').textContent,/4 \/ 5 批未能读取/);
    api.projectForgeGetBatchBulk=(_,ids)=>{sizes.push(ids.length);return ok({byBatch:Object.fromEntries(ids.map(id=>[id,[fixtureNode(id)]]))});};
    doc.querySelector('[data-graph-error] button').click();await w.renderBlueprint();
    assert.equal(doc.querySelectorAll('.bp-card').length,5);assert.deepEqual(sizes,[5,4]);
    api.projectForgeGetProject=id=>ok({...data(id),timeline:[{id:2,node_count:0,files:[]}]});
    await select('A');api.projectForgeGetBatchBulk=()=>ok({byBatch:{2:[]}});await w.renderBlueprint();
    assert.match($('pane-blueprint').textContent,/没有文件改动/);assert.equal($('pane-blueprint').dataset.loadedFor,'A');
});

test('graph: superseded response cannot affect current snapshot; old API still reads serially',async t=>{
    const {api,select,w,doc}=await start(t);await select('A');const late=Promise.withResolvers();
    api.projectForgeGetBatchBulk=()=>late.promise;const old=w.renderBlueprint();await pause();
    delete api.projectForgeGetBatchBulk;api.projectForgeGetBatch=()=>ok({nodes:[fixtureNode(9)]});
    await select('C');await w.renderBlueprint();late.resolve(ok({byBatch:{9:[{...fixtureNode(9),reason:'wrong-scope'}]}}));await old;
    assert.equal(doc.querySelector('.bp-host').dataset.project,'C');assert.doesNotMatch(doc.body.textContent,/wrong-scope/);
});

test('local write echo and matching poll suppressed; unrelated event cannot drop current project invalidation',async t=>{
    const {api,select,run,notify}=await start(t);let reads=0;
    api.projectForgeGetProject=id=>{reads++;return ok({...data(id),pollStamp:'s1',workplanSnapshot:{sections:{}}});};
    api.projectForgeGetHome=()=>assert.fail('unexpected duplicate read');
    await select('A');run("state.localTaskRequest='local'");
    notify({projectId:'A',requestId:'local',action:'change-task'});notify({source:'poll',changes:[{id:'A',stamp:'s1'}]});await pause(210);assert.equal(reads,1);
    notify({projectId:'A',requestId:'other',action:'change-task'});notify({projectId:'C'});await pause(210);assert.equal(reads,2);
    notify({source:'poll',changes:[{id:'A',stamp:'s2'}]});await pause(210);assert.equal(reads,3);
});

test('notification racing disconnect: failed list stops the reload chain, reconnect reads once',async t=>{
    const {api,select,notify,$,run}=await start(t);
    await select('A');let calls=[];let up=false;
    api.projectForgeListProjects=()=>{calls.push('list');return up?ok(projects):{success:false,error:'offline'};};
    api.projectForgeGetProject=id=>{calls.push('detail');return ok({...data(id),workplanSnapshot:{sections:{}}});};
    notify({projectId:'A'});await pause(240);
    assert.deepEqual(calls,['list']);assert.equal(run('state.detail.project.id'),'A');
    assert.ok($('refresh-btn').classList.contains('pf-updated'));
    up=true;notify({source:'reconnected'});await pause(240);
    assert.deepEqual(calls,['list','list','detail']);assert.equal($('refresh-btn').classList.contains('pf-updated'),false);
});

test('list acceptance requires reading report and submits the displayed revision',async t=>{
    const {api,doc,$}=await start(t);let calls=[];
    api.projectForgeGetProject=id=>ok({...data(id),reviewRevision:'report-from-service'});
    api.projectForgeAcceptProject=(...args)=>{calls.push(args);return {success:false,error:'报告已更新'};};
    doc.querySelector('.project-accept').click();await pause();assert.equal(calls.length,0);
    assert.ok($('pane-report').classList.contains('active'));
    doc.querySelector('[data-review-project]').click();$('confirm-ok').click();await pause();
    assert.equal(calls.length,1);assert.equal(calls[0][2],'report-from-service');assert.match($('toast').textContent,/报告已更新/);
});

test('lazy workbench views update from the latest snapshot, never the old project',async t=>{
    const {api,doc,select,w,$}=await start(t);
    let version=1;
    api.projectForgeGetProject=id=>ok({...data(id), files:[{file_path:id+version+'.js',edits:1,last_node:1}],project:{...data(id).project,report:'review-'+id+version}});
    await select('A');
    for(const id of ['pane-files','pane-timeline','pane-report'])assert.equal($(id).childElementCount,0);
    w.switchTab('files');assert.ok(doc.querySelector('[data-file="A1.js"]'));
    w.switchTab('report');assert.match($('pane-report').textContent,/review-A1/);
    w.switchTab('overview');version++;await w.selectProject('A',{keepTab:true});
    assert.equal($('pane-files').childElementCount,0);
    w.switchTab('files');assert.ok(doc.querySelector('[data-file="A2.js"]'));
    await select('B');w.switchTab('report');assert.match($('pane-report').textContent,/review-B2/);
    assert.doesNotMatch($('pane-report').textContent,/review-A/);
});

test('task edits retain row identity, safe text and focus; filter, reorder, permission changes rebind',async t=>{
    const {api,doc,select,w,$}=await start(t);
    let todos=Array.from({length:200},(_,i)=>({seq:i+1,status:'pending',title:'task '+i}));
    api.projectForgeChangeTask=()=>{};
    let write=true;
    api.projectForgeGetProject=id=>ok({...data(id),todos,boardRevision:'version',project:{...data(id).project,rootInfo:{writable:write}}});
    await select('A');
    const row=()=>doc.querySelector('[data-sea="edit"][data-value="2"]');
    const old=row(),plan=$('pf-plan').querySelector('button');old.focus();
    todos=todos.map((x,i)=>i===1?{...x,title:'<img src=x>',note:'<b>note</b>'}:x);
    await w.selectProject('A',{keepTab:true});assert.equal(row(),old);assert.equal(doc.activeElement,old);
    assert.equal($('pf-plan').querySelector('button'),plan);
    assert.equal(row().querySelector('img,b'),null);assert.match(row().textContent,/note/);
    todos=todos.slice().reverse();todos[0]={...todos[0],status:'done'};write=false;
    await w.selectProject('A',{keepTab:true});assert.equal(doc.querySelector('.sea-title').dataset.value,'200');
    assert.equal(doc.querySelectorAll('.sea-tick:disabled').length,200);
    doc.querySelector('[data-sea="filter"][data-value="done"]').click();assert.equal(doc.querySelectorAll('.sea-task').length,1);
    doc.querySelector('[data-sea="filter"][data-value="all"]').click();assert.equal(doc.querySelectorAll('.sea-task').length,200);
    assert.equal(new Set([...doc.querySelectorAll('.sea-title')].map(b=>b.dataset.value)).size,200);
});

test('editor dependencies: no startup loads; shared core, retry, no untrusted path',async t=>{
    const {run,w,doc}=await start(t);run(read('-editor.js'));
    const calls=[];let fail=true;
    doc.head.append=s=>{calls.push(s.src);queueMicrotask(()=>{if(fail){fail=false;s.onerror();}else {w.CodeMirror=class {};s.onload();}});};
    await assert.rejects(w.loadForgeEditor('python'),/重试/);
    await Promise.all([w.loadForgeEditor('python'),w.loadForgeEditor('python'),w.loadForgeEditor('../secret')]);
    assert.equal(calls.filter(x=>x.endsWith('/codemirror.js')).length,2);
    assert.equal(calls.filter(x=>x.endsWith('/python.js')).length,1);
    assert.equal(calls.some(x=>x.includes('secret')||x.endsWith('/merge.js')),false);
});

