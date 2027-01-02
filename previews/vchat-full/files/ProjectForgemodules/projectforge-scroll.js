'use strict';
// Classic script: shares the existing selection, IPC helpers and draft guards.
window.createForgeScroll = ({escapeHtml, $, state, api, statusBadge, KIND_LABEL, displayActor, fmtTime, switchTab, getSignature, call, selectProject, toast, updateNotice, loadProjects, applyTheme, historyByFilters, renderProjectList, showProjectView, renderDeskHome, resetSelection, selecting}) => {
    let filter='all', saving=false, editor=null;
    const pref=name=>'forge-scroll:'+name;
    const e=value=>escapeHtml(value);
    const theme=()=>['light','dark'].includes(localStorage.getItem(pref('theme'))) ? localStorage.getItem(pref('theme')) : '';
    const button=(action,label,value='',cls='')=>`<button type="button" class="${cls}" data-sea="${action}" data-value="${e(value)}">${e(label)}</button>`;
    const labels={pending:'待开始',doing:'进行中',blocked:'暂停 / 阻塞',done:'已完成'};
    let boardKey, headerKey, filterKey;
    function selected(changed){
        if(changed) boardKey = headerKey = filterKey = null;
        if(changed)filter='all';

        for(const b of document.querySelectorAll('.sea-links button'))b.removeAttribute('aria-current');
    }
    const SUN_SVG='<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32l1.41-1.41"/></svg>';
    const MOON_SVG='<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
    function syncThemeButton(light){
        const btn=document.querySelector('[data-sea="theme"]');
        if(!btn)return;
        btn.innerHTML=light?MOON_SVG:SUN_SVG;
        const tip=light?'切换深色主题（右键跟随客户端）':'切换浅色主题（右键跟随客户端）';
        btn.title=tip;
        btn.setAttribute('aria-label',tip);
    }
    function home(projects){
        $('sea-heading').textContent='工作总览';
        const due=projects.filter(p=>p.status==='review'), open=projects.filter(p=>(p.status||'active')==='active');
        $('desk-summary').textContent=projects.length ? [projects.length+' 个工程',due.length?due.length+' 个等你验收':'',open.length?open.length+' 个开放中':''].filter(Boolean).join(' · ')+'。按最近活动排序，点工程进入工作台。' : '暂无工程。可以在对话中请助手创建，或从源码分页浏览工作区。';
        const inbox=$('sea-inbox');
        if(inbox)inbox.innerHTML=due.length?`<section class="sea-inbox" aria-label="等你验收"><h2>等你验收<b>${due.length}</b></h2>${due.map(p=>`<button type="button" class="sea-inbox-row" data-sea="review" data-value="${e(p.id)}"><span class="sea-inbox-name">${e(p.name)}</span><small>${e(p.id)} · ${e(p.workspace_alias||'-')} · ${p.progress?.total?'任务 '+e(p.progress.text):'暂无任务'} · ${p.stats?.nodeCount||0} 次变动 · ${e(fmtTime(p.stats?.lastAt||p.updated_at))}</small><span class="sea-inbox-go">打开验收报告 →</span></button>`).join('')}</section>`:'';
        const metrics=$('sea-home-metrics');
        if(metrics){
            if(!projects.length){metrics.replaceChildren();}
            else {
                const totalTodos=projects.reduce((n,p)=>n+(p.progress?.total||0),0);
                const doneTodos=projects.reduce((n,p)=>n+(p.progress?.done||0),0);
                const totalNodes=projects.reduce((n,p)=>n+(p.stats?.nodeCount||0),0);
                const reviewCount=projects.filter(p=>p.status==='review').length;
                metrics.innerHTML=`<span class="sea-stat-chip"><b>${projects.length}</b><span>工程</span></span>`
                    +`<span class="sea-stat-chip is-accent"><b>${totalTodos?`${doneTodos}/${totalTodos}`:'0'}</b><span>任务进度</span></span>`
                    +`<span class="sea-stat-chip"><b>${totalNodes}</b><span>次变动</span></span>`
                    +(reviewCount?`<span class="sea-stat-chip is-warn"><b>${reviewCount}</b><span>待验收</span></span>`:'');
            }
        }
        if(!state.currentId)document.querySelector('.sea-links button')?.setAttribute('aria-current','true');
    }
    function goHome(){
        if(!window.forgePlan.canLeave() || !window.forgeWorkspace.canLeave() || $('sea-editor').open)return;
        resetSelection();
        // Drafts live in forgePlan, not in stale DOM on returning to the same project.
        $('pf-plan').replaceChildren();delete $('pf-plan').dataset.project;
        showProjectView(false);renderProjectList();renderDeskHome();
        $('empty-state').scrollTop=0;
        updateNotice(false);void loadProjects();
    }
    function writable(d){return !!(api.projectForgeChangeTask && d?.boardRevision && d.project.rootInfo?.writable===true && !d.project.deleted_at);}
    function draw(includeBoard=true){
        const d=state.detail;
        if(!d)return;
        const {project:p,todos:tasks,home:plan}=d;
        const fields=plan?.sections||{}, finished=tasks.filter(t=>t.status==='done').length;
        const ratio=tasks.length?finished/tasks.length:0;
        const head=e(p.name||p.id);
        const counts=tasks.length<=64?tasks.map(t=>`<i class="sea-${e(t.status)}"></i>`).join(''):`<i style="background:linear-gradient(to right,var(--sea-green) ${ratio*100}%,var(--pf-border) 0)"></i>`;
        const nextHeader = JSON.stringify([head,counts,p.status,p.deleted_at,p.workspace_alias,p.rootInfo?.workspaceAlias,p.id,fields['目标'],finished,tasks.length]);
        if (nextHeader !== headerKey) {
            headerKey = nextHeader;
            $('sea-heading-info').innerHTML=`<div class="sea-kicker">${statusBadge(p)} / ${e(p.workspace_alias||p.rootInfo?.workspaceAlias||p.id)}</div>
            <h1>${head}</h1>
            ${fields['目标']?`<p title="${e(fields['目标'])}">${e(fields['目标'])}</p>`:''}
            <div class="sea-progress"><span>${counts}</span>${tasks.length?`${finished} / ${tasks.length} <b>${Math.round(100*ratio)}%</b>`:'暂无任务'}</div>`;

        }
        const reportTab=document.querySelector('.tab[data-tab="report"]'), due=p.status==='review'&&!p.deleted_at;
        let dueMark=reportTab?.querySelector('.tab-due');
        if(reportTab&&due&&!dueMark){dueMark=document.createElement('span');dueMark.className='tab-due';dueMark.textContent='待处理';reportTab.append(dueMark);}
        else if(!due)dueMark?.remove();
        if (includeBoard) drawBoard();
    }
    function drawBoard(){
        const d=state.detail;
        const {project:p,todos:tasks,files,timeline,home:plan}=d;
        const fields=plan?.sections||{}, ratio=tasks.length && tasks.every(t=>t.status==='done') ? 1 : 0;
        const active=tasks.filter(t=>t.status==='doing');
        const current=fields['当前工作']||active[0]?.title||(tasks.length&&ratio===1?'任务已完成':tasks.find(t=>t.status==='pending')?.title||'尚未安排当前工作');
        const line=fields['当前工作']?'当前工作':active.length?'进行中的任务':tasks.some(t=>t.status==='pending')?'下一项待办':'当前进度';
        const last=timeline.slice(0,3);
        const allDone=tasks.length>0&&tasks.every(t=>t.status==='done');
        const key=JSON.stringify([line,writable(d),last,files.length,p.status,p.deleted_at,allDone,tasks.length,!!fields['待用户回应']]);
        if(boardKey === key){
            const title=$('sea-board').querySelector('.sea-now h3');
            if(title.textContent!==current){
                if (title.firstChild) title.firstChild.data=current;
                else title.textContent=current;
            }
            drawTasks();return;
        }
        boardKey=key;
        filterKey=null;
        const priorTasks=$('sea-tasks');
        $('sea-board').innerHTML=`<div class="sea-center">
            ${p.status==='review'&&!p.deleted_at?`<div class="sea-due" role="status"><span><b>${allDone?tasks.length+' 项任务全部完成':'已提交验收'}</b>，这个工程等你验收。</span>${button('tab','打开验收报告 →','report','sea-due-go')}</div>`:''}
            <div class="sea-now"><small>${line}</small><h3>${e(current)}</h3>${button('plan','查看工作计划 →')}</div>
            <div class="sea-row"><h2>任务清单</h2>${writable(d)?button('add','＋ 添加任务','','sea-outline'):'<small>只读 · 请检查工程权限与服务版本</small>'}</div>
            <div id="sea-filters"></div><div id="sea-tasks"></div>
            <div class="sea-row sea-spaced"><h3>最近施工</h3>${button('tab','全部记录 →','timeline')}</div>
            ${last.map(b=>`<button type="button" class="sea-history" data-review="${e(b.id)}"><span>${e(b.reason||KIND_LABEL[b.kind]||'未记录原因')}</span><small>${e(displayActor(b.maid||'未署名'))} · ${e(fmtTime(b.created_at))} ↗</small></button>`).join('')||'<p class="sea-quiet">尚无文件变动，修改文件后会在这里显示。</p>'}
            <div class="pr-related">${files.length?button('tab','查看 '+files.length+' 个改动文件','files'):''}${p.status==='review'?button('tab','查看验收报告','report'):''}${fields['待用户回应']?button('plan','查看计划中的待回应内容','待用户回应'):''}</div>
            </div>`;
        if(priorTasks && priorTasks.dataset.owner===p.id)$('sea-tasks').replaceWith(priorTasks);
        drawTasks();
    }
    function drawTasks(){
        const d=state.detail;
        const choices={all:'全部',open:'未完成',doing:'进行中',blocked:'暂停 / 阻塞',done:'已完成'};
        const matches=(t,k)=>k==='all'||(k==='open'?t.status!=='done':t.status===k);
        const nextFilters=Object.keys(choices).map(k=>button('filter',`${choices[k]} ${d.todos.filter(t=>matches(t,k)).length}`,k,filter===k?'selected':'')).join('');
        if(filterKey!==nextFilters){$('sea-filters').innerHTML=nextFilters;filterKey=nextFilters;}
        const can=writable(d),host=$('sea-tasks');
        if(host.dataset.owner!==d.project.id)host.dataset.owner=d.project.id;
        const rows=d.todos.filter(t=>matches(t,filter));
        if ((rows.length>64) !== host.classList.contains('pf-long')) {
            host.replaceChildren();
            host.classList.toggle('pf-long',rows.length>64);
        }
        if (!rows.length) {
            host.innerHTML='<p class="sea-quiet">'+(d.todos.length?'这个筛选下没有任务。':'从第一项任务开始。')+'</p>';
            return;
        }
        const fill=(root,items)=>window.forgeRender.syncForgeRows(root,items,t=>t.seq,t=>[t.title,t.note,t.status,t.updated_at,t.updated_by,can],t=>{
            const done=t.status==='done',status=e(t.status);
            return `<div class="sea-task sea-${status}">
                <button type="button" class="sea-tick" data-sea="tick" data-value="${t.seq}" aria-label="${done?'重新打开':'完成'}任务 ${t.seq}" ${can?'':'disabled'}>${done?'✓':t.status==='doing'?'•':t.status==='blocked'?'Ⅱ':''}</button>
                <button type="button" class="sea-title" data-sea="edit" data-value="${t.seq}"><em>${String(t.seq).padStart(2,'0')}</em><span>${e(t.title)}${t.note?`<small>${e(t.note)}</small>`:''}</span>${can?'<span class="sea-edit-hint" aria-hidden="true">编辑</span>':''}</button>
                <small class="sea-actor" title="最近更新者 · ${e(fmtTime(t.updated_at))}">${e(displayActor(t.updated_by||'—'))}</small>
                ${button('status',labels[t.status]||t.status,t.seq,'sea-status')}</div>`;
        },(node,t)=>{
            if (!node.classList.contains('sea-'+t.status) || node.querySelector('.sea-tick').disabled===can) return false;
            const label=node.querySelector('.sea-title span'), actor=node.querySelector('.sea-actor');
            if (label.firstChild?.nodeType===3) {
                if(label.firstChild.data!==t.title)label.firstChild.data=t.title;
            } else label.prepend(document.createTextNode(t.title));
            let small=label.querySelector('small');
            if(t.note){
                if(!small){ small=document.createElement('small'); label.append(small); }
                if(small.textContent!==t.note)small.textContent=t.note;
            } else small?.remove();
            actor.title='最近更新者 · '+fmtTime(t.updated_at);
            const actorName=displayActor(t.updated_by||'—');
            if(actor.textContent!==actorName)actor.textContent=actorName;
            return true;
        });
        if(rows.length<=64){fill(host,rows);return;}
        const size=12;
        let i=0;
        for(let start=0;start<rows.length;start+=size){
            let group=host.children[i++];
            if(!group){group=document.createElement('div');host.append(group);}
            const items=rows.slice(start,start+size);
            if(group.dataset.count!==String(items.length)){
                group.dataset.count=String(items.length);
                group.style.containIntrinsicBlockSize='auto '+items.length*4+'em';
            }
            fill(group,items);
        }
        while(host.childElementCount>i)host.lastElementChild.remove();
    }
    function openPlan(key){
        switchTab('overview');$('sea-plan').open=true;
        const row=key && Array.from($('pf-plan').querySelectorAll('[data-key]')).find(r=>r.dataset.key===key);
        (row||$('sea-plan')).scrollIntoView?.({block:'nearest'});
    }
    function focus(on){
        document.body.classList.toggle('sea-zen',on);
        const btn=document.querySelector('[data-sea="focus"]');
        btn.textContent=on?'退出专注':'专注';btn.setAttribute('aria-pressed',String(on));
    }
    function setPref(key,on){
        document.body.classList.toggle('sea-'+key,on);
        const b=document.querySelector(`[data-sea="${key}"]`);b.setAttribute('aria-pressed',String(on));
        if(key==='large')b.textContent=on?'字−':'字＋';
    }
    function edit(t,mode){
        const d=state.detail, dlg=$('sea-editor'), can=writable(d);
        if(selecting() || saving || dlg.open)return;
        editor={id:d.project.id,revision:d.boardRevision,seq:t?.seq};
        const isStatus=mode==='tick'||mode==='status';
        const next=t?.status==='done'?'pending':'done';
        const options=mode==='tick'?[next]:Object.keys(labels).filter(k=>k!==t?.status);
        const verbs={pending:'重新打开为待办',doing:'标为进行中',blocked:'暂停任务',done:'标为已完成'};
        const fields=`<label>任务标题<input id="sea-title" required maxlength="300" value="${e(t?.title)}"></label>`+(t?`<label>要求与备注<textarea id="sea-note" rows="6" maxlength="4096">${e(t.note)}</textarea></label>`:'');
        dlg.innerHTML=`<form><small>${e(d.project.name)} / ${t?'任务 #'+t.seq:'新建任务'}</small>
            <h2 id="sea-editor-heading">${!can?'任务详情':isStatus?'调整任务状态':t?'编辑任务':'添加任务'}</h2>
            ${!can?`<h3>${e(t?.title)}</h3><p>${e(t?.note)}</p><p>只读 · 当前服务或工程未开放任务写入。</p>`:isStatus?`<h3>${e(t.title)}</h3><p>当前：${labels[t.status]}</p><label>修改为<select id="sea-status">${options.map(k=>`<option value="${k}">${verbs[k]}</option>`).join('')}</select></label><p>仅更新任务清单，不会启动或停止程序。</p>`:fields}
            ${can?`<label>操作署名<input id="sea-actor" maxlength="100" required value="${e(getSignature()||'用户')}"></label>`:''}
            <footer>${can&&t&&!isStatus?button('remove','删除任务','','sea-remove'):''}${button('close',can?'取消':'关闭')}${can?'<button class="sea-submit" type="submit">确认保存</button>':''}</footer></form>
            ${can&&t&&!isStatus?`<section id="sea-remove-confirm" hidden>
                <small>${e(d.project.name)} / 任务 #${t.seq}</small>
                <h2 id="sea-remove-heading">删除任务「${e(t.title)}」？</h2>
                <p>只从清单移除，不会删除文件、撤销改动或停止运行中的程序。</p>
                <footer>${button('back','取消')}${button('confirm-remove','确认删除','','sea-remove-solid')}</footer>
            </section>`:''}<div role="alert" id="sea-error"></div>`;
        dlg.setAttribute('aria-labelledby','sea-editor-heading');
        dlg.showModal();
    }
    async function submit(event){
        event.preventDefault();
        if(event.target.hidden || !$('sea-actor'))return;
        await saveTask(false);
    }
    async function saveTask(removing){
        if(saving||!editor)return;
        const {id,seq,revision}=editor;
        const rawSig=$('sea-actor')?.value?.trim() || '';
        const payload={projectId:id,seq,revision,signature:removing ? (rawSig || getSignature() || '用户') : $('sea-actor').value};
        if(removing)payload.op='remove';
        else if($('sea-status'))Object.assign(payload,{op:'status',status:$('sea-status').value});
        else Object.assign(payload,{op:seq?'edit':'add',title:$('sea-title').value,note:$('sea-note')?.value});
        const dlg=$('sea-editor');
        if(id!==state.currentId||revision!==state.detail?.boardRevision){$('sea-error').textContent='工程已变化，请重新打开任务。';return;}
        saving=true;
        const controls=dlg.querySelectorAll('input,select,textarea,button');controls.forEach(c=>c.disabled=true);
        $('sea-error').textContent='正在保存…';
        try {
            state.localTaskRequest = window.crypto.randomUUID();
            const data=await call(api.projectForgeChangeTask({...payload,requestId:state.localTaskRequest}));
            if(data?.projectId!==id || (removing && (data.removed!==true || data.seq!==seq)))throw Error('服务未确认操作，请刷新核对');
            dlg.close();
            if(id!==state.currentId)return;
            if(payload.op==='add')filter='all';
            const applied=await selectProject(id,{keepTab:true});
            if(id===state.currentId)toast(`任务 #${data.seq} ${removing?'已删除':'已保存'}`+(applied?'':'，请刷新查看'),'success');
            if (!applied) updateNotice(true);
        } catch(error){
            $('sea-error').textContent=error.message;updateNotice(true);
        } finally {saving=false;controls.forEach(c=>c.disabled=false);}
    }
    async function action(b){
        const act=b.dataset.sea,v=b.dataset.value;
        if(act==='close'){if(!saving)$('sea-editor').close();return;}
        if(act==='remove'||act==='back'||act==='confirm-remove'){
            const dlg=$('sea-editor'), confirm=$('sea-remove-confirm'), form=dlg.querySelector('form');
            if(saving||!dlg.open||!confirm||!editor?.seq||!writable(state.detail))return;
            if(act==='confirm-remove'){
                if(!confirm.hidden && form.hidden)await saveTask(true);
                return;
            }
            if(act==='remove' && !$('sea-actor').reportValidity())return;
            form.hidden=act==='remove';confirm.hidden=!form.hidden;
            dlg.setAttribute('aria-labelledby',form.hidden?'sea-remove-heading':'sea-editor-heading');
            dlg.scrollTop=0;
            $('sea-error').textContent='';
            dlg.querySelector(form.hidden?'[data-sea=back]':'[data-sea=remove]').focus();
            return;
        }
        if(act==='home'){goHome();return;}
        if(act==='focus'){focus(!document.body.classList.contains('sea-zen'));return;}
        if(act==='large'){
            const on=!document.body.classList.contains('sea-large');localStorage.setItem(pref('large'),on?'1':'0');setPref('large',on);return;
        }
        if(act==='theme'){
            localStorage.setItem(pref('theme'),document.body.classList.contains('light-theme')?'dark':'light');applyTheme();return;
        }
        if(act==='reply'||act==='review'){
            if(await selectProject(v) && state.currentId===v){if(act==='review')switchTab('report');else openPlan('待用户回应');}return;
        }
        if(!state.detail)return;
        if(act==='filter'){filter=v;drawTasks();return;}
        if(act==='tab'){switchTab(v);document.querySelector('.tab-body').scrollTop=0;return;}
        if(act==='file'){historyByFilters({file:v});return;}
        if(act==='plan'){openPlan(v);return;}
        if(act==='add'){edit(null,act);return;}
        const t=state.detail.todos.find(item=>item.seq===Number(v));
        if(t)edit(t,act);
    }
    function bind(){
        localStorage.removeItem(pref('type'));
        setPref('large',localStorage.getItem(pref('large'))==='1');
        syncThemeButton(document.body.classList.contains('light-theme'));
        const dlg=$('sea-editor');
        dlg.addEventListener('submit',submit);
        dlg.addEventListener('cancel',ev=>{if(saving)ev.preventDefault();});
        window.addEventListener('beforeunload',ev=>{if(saving||dlg.open){ev.preventDefault();ev.returnValue='';}});
        document.addEventListener('click',event=>{
            const b=event.target.closest('button[data-sea]');
            if(b && b.closest('.sea-tools,.sea-links,#sea-board,#sea-inbox,#sea-editor'))void action(b).catch(err=>toast(err.message,'error'));
        });
        document.querySelector('[data-sea="theme"]').addEventListener('contextmenu',event=>{
            event.preventDefault();localStorage.removeItem(pref('theme'));applyTheme();toast('已恢复跟随客户端');
        });
        document.addEventListener('keydown',event=>{
            if(event.key==='Escape'&&!$('pi-review')?.open&&!dlg.open&&$('confirm-modal').hidden&&$('node-modal').hidden)focus(false);
        },true);
    }
    return {bind,draw,drawBoard,home,selected,theme,syncThemeButton};
};
