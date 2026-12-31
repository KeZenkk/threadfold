import {computeLineDiff} from '../modules/ui-system/line-diff.js';
import {manifest,confirmed} from '../modules/shared/forge-group.mjs';
import {canUndo} from '../modules/shared/forge-restore.mjs';

export function reviewBatch({state,api,batchId,call,getSignature,escapeHtml:e,bpValidBatch,openNode,displayActor,fmtTime,refresh,toast,valid,compare}) {
    const snapshot=state.detail, project=snapshot.project, projectId=project.id;
    const dlg=document.createElement('dialog');dlg.id='pi-review';dlg.setAttribute('aria-label','审查施工批次');
    const batches=snapshot.timeline;
    let index=batches.findIndex(b=>b.id===batchId),nodes=[],pos=0,readToken=0,detail=null,preview=null,busy=false;
    let mode=window.innerWidth>=1024?'pair':'inline';
    let rendering=false;
    const marked=new Set();
    if(index<0||!valid()||document.getElementById('pi-review'))return;
    const writable=project.rootInfo?.writable===true&&!project.deleted_at&&typeof api.projectForgeUndoGroup==='function';
    dlg.innerHTML=`<header><b>${e(project.name)}</b><span id="pr-batch"></span><div class="pr-nav"><button data-act="prev" title="上一批 (K)">↑</button><button data-act="next" title="下一批 (J)">↓</button></div><button data-act="close" aria-label="关闭审查">关闭</button></header>
    <div class="pr-layout"><aside><div id="pr-reason"></div><div id="pr-author"></div><label id="pr-all"><input type="checkbox"> 选择可撤销的编辑</label><div id="pr-list"></div></aside>
    <section><div id="pr-path"></div><div class="pr-options"><strong id="pr-label"></strong><div><button data-mode="pair">并排</button><button data-mode="inline">行内</button><button data-mode="changes">只看变化</button></div></div><div id="pr-meta"></div><div id="pr-code" tabindex="0"></div></section></div>
    <footer><div id="pr-status" role="status"></div><div><button data-act="detail">单文件详情</button><button data-act="back" hidden>调整选择</button><button data-act="preview" class="pr-primary">预览撤销</button><button data-act="write" class="pr-confirm" hidden>确认撤销</button></div></footer>`;
    document.body.append(dlg);
    const $=s=>dlg.querySelector(s),act=a=>$(`[data-act="${a}"]`),say=t=>$('#pr-status').textContent=t;
    const open=()=>dlg.open&&valid()&&state.detail===snapshot&&state.currentId===projectId;
    const dirty=f=>window.ProjectForgeSource?.editingFile?.(project,f);
    const ids=()=>[...marked].sort((a,b)=>a-b);
    const eligible=n=>['edit','rollback'].includes(n.op)&&n.before_hash!==null&&n.after_hash!==null;
    const list=()=>preview?preview.rows:nodes;
    const code=$('#pr-code');
    function controls(){
        const count=marked.size,planned=!!preview;
        for(const a of ['prev','next'])act(a).disabled=busy||planned||(a==='prev'?index===0:index===batches.length-1);
        act('close').disabled=busy;
        act('back').hidden=act('write').hidden=!planned;
        act('detail').hidden=act('preview').hidden=planned;
        act('back').disabled=busy;act('write').disabled=busy||rendering;
        act('detail').disabled=!detail||busy;
        act('preview').disabled=!count||!writable||busy;
        act('preview').textContent=`预览撤销${count?' · '+count:''}`;
        act('write').textContent=`确认撤销 ${count} 份`;
        $('#pr-all').hidden=planned||!writable;
        const all=$('#pr-all input'),total=nodes.filter(eligible).length;
        all.checked=!!total&&count===total;all.indeterminate=count>0&&count<total;all.disabled=busy||!total;
        for(const input of dlg.querySelectorAll('#pr-list input'))input.disabled=busy;
        $('#pr-label').textContent=planned?'当前文件 → 撤销后':'当时的改动前 → 改动后';
    }
    function files(){
        $('#pr-list').innerHTML=list().map((n,i)=>{
            const path=preview?n.file:n.file_path;
            const box=!preview&&writable&&eligible(n)?`<input type="checkbox" data-check="${i}" aria-label="选择 ${e(path)}" ${marked.has(n.id)?'checked':''}>`:'';
            return `<div>${box}<button data-pos="${i}" aria-current="${i===pos}">${e(path)}${!preview&&!eligible(n)?'<small>单份查看</small>':''}</button></div>`;
        }).join('');controls();
    }
    function render(){
        for(const btn of dlg.querySelectorAll('[data-mode]'))btn.setAttribute('aria-pressed',String(btn.dataset.mode===mode));
        code.replaceChildren();code.scrollTop=0;code.scrollLeft=0;
        const r=preview?.rows[pos],before=r?.current??detail?.before,after=r?.candidate??detail?.after;
        if(!before||!after)return;
        const filePath=r?.file??detail.node.file_path;
        const info=$('#pr-meta');
        info.textContent=r?`${before.size} → ${after.size} 字节 · 只撤所选编辑，保留可分离的后续修改`:detail.laterChanges?`此后又有 ${detail.laterChanges} 次改动。预览时将重新读取磁盘。`:'历史快照 · 不代表当前磁盘内容';
        if(!r&&!canUndo(detail)){code.textContent='不支持精确文本撤销，请打开单文件详情查看快照与恢复选项。';return;}
        const left=before.text,right=after.text;
        if(typeof left!=='string'||typeof right!=='string'){code.textContent='未取得完整文本，无法对比。';return;}
        const token=++readToken;
        rendering=false;controls();
        if(mode==='pair'){
            rendering=true;controls();
            code.textContent='正在加载并排视图…';
            compare(code,{left,right,filePath},()=>open()&&token===readToken).then(()=>{
                if(open()&&token===readToken){rendering=false;controls();}
            }).catch(err=>{if(open()&&token===readToken)code.textContent=err.message+' 请改用行内查看。';});return;
        }
        try {
            const diff=computeLineDiff(left,right);
            const rows=mode==='changes'?diff.rows.filter(row=>row.type!=='same'):diff.rows;
            if(diff.approximate)info.textContent+=' · 大段变化，按块展示';
            if(left.endsWith('\n')!==right.endsWith('\n'))info.textContent+=right.endsWith('\n')?' · 增加末尾换行':' · 移除末尾换行';
            if(!rows.length){code.textContent='无行内容变化，请核对换行和文件格式。';return;}
            let cursor=0;const more=document.createElement('button');more.textContent='继续显示';
            function next(){more.remove();const end=Math.min(rows.length,cursor+350);let html='';
                for(;cursor<end;cursor++){
                    const row=rows[cursor],sign=row.type==='del'?'−':row.type==='add'?'+':' ';
                    html+=`<div class="pr-${row.type}"><i>${row.oldLine??''}</i><i>${row.newLine??''}</i><b>${sign}</b><span>${e(row.text)}</span></div>`;
                }
                code.insertAdjacentHTML('beforeend',html);if(cursor<rows.length)code.append(more);
            }
            more.onclick=next;next();
        }catch(err){rendering=true;controls();code.textContent=err.message+' 请改用并排查看。';}
    }
    async function select(i){
        const n=list()[i];if(!n)return;
        pos=i;const token=++readToken;detail=null;
        for(const btn of dlg.querySelectorAll('[data-pos]'))btn.setAttribute('aria-current',String(Number(btn.dataset.pos)===pos));
        $('#pr-path').textContent=preview?n.file:n.file_path;$('#pr-meta').textContent='';controls();
        if(preview){render(); return;}
        code.textContent='读取中…';
        try{
            const data=await call(api.projectForgeGetNode(projectId,n.id));
            if(!open()||token!==readToken)return;
            if(data?.node?.id!==n.id||data.node.project_id!==projectId||data.node.batch_id!==batches[index].id||data.node.file_path!==n.file_path)throw Error('记录身份不符，请重新打开。');
            detail=data;controls();render();
        }catch(err){if(token===readToken)code.textContent=err.message;}
    }
    async function page(next){
        if(!batches[next]||busy||preview)return;
        index=next;marked.clear();nodes=[];detail=null;const token=++readToken;
        const b=batches[index];files();code.textContent='正在读取…';$('#pr-meta').textContent=$('#pr-path').textContent='';
        $('#pr-batch').textContent=`施工记录 · b${b.id} · ${index+1}/${batches.length}`;
        $('#pr-reason').textContent=b.reason||'未记录原因';$('#pr-author').textContent=`${displayActor(b.maid||'未署名')} · ${fmtTime(b.created_at)}`;
        say(writable?'勾选本次要撤销的文件。J / K 切换批次。':'只读审查 · 请检查权限与服务版本。');
        try{
            const result=await call(api.projectForgeGetBatch(projectId,b.id));
            if(token!==readToken||!open())return;
            if(!bpValidBatch(projectId,b,result?.nodes))throw Error('记录不完整，请重新打开。');
            nodes=result.nodes;files();if(nodes.length)await select(0);else code.textContent='此批没有文件。';
        }catch(err){if(token===readToken)code.textContent=err.message;}
    }
    function guard(){
        if(!open()||state.detail.project.deleted_at||!writable)throw Error('工程已切换或不可写，请重新打开。');
        const draft=nodes.find(n=>marked.has(n.id)&&dirty(n.file_path));
        if(draft)throw Error(`${draft.file_path} 有未保存的编辑，请先处理。`);
    }
    async function previewGroup(){
        if(busy||!marked.size||preview)return;
        guard();const signature=getSignature();if(!signature)throw Error('请先在右上角填写署名。');
        const base={projectId,batchId:batches[index].id,signature,ids:ids()};
        busy=true;controls();say('正在逐文件核对…');
        try{
            const data=await call(api.projectForgeUndoGroup({...base,dryRun:true}));guard();
            if(data?.status!=='dryRun'||!data.requestId)throw Error('没有得到有效的预览。');
            const rows=manifest(data.rows,base.ids);
            if(rows.some(r=>!nodes.some(n=>n.id===r.nodeId&&n.file_path===r.file)))throw Error('撤销文件清单与所选不符。');
            preview={rows:data.rows,write:{...base,rows,dryRun:false,requestId:data.requestId}};
            pos=0;files();await select(0);say(`请逐份核对 · 由 ${signature} 撤销 ${rows.length} 份编辑。未选文件不变。`);
        }finally{busy=false;controls();}
    }
    async function commit(){
        if(busy||rendering||!preview)return;guard();
        const {write}=preview;busy=true;controls();say('正在提交…');
        let result;
        try{result=await call(api.projectForgeUndoGroup(write));}
        catch(error){result={status:'unknown',message:error.message};}
        busy=false;
        if(confirmed(result,write)){
            dlg.close();toast(`已撤销 ${write.ids.length} 份编辑 · 新记录 b${result.batchId}`,'success');
            if(valid())await refresh(projectId);return;
        }
        if(result?.status==='conflict'||result?.status==='planningRejected'){
            back();say(result.message||'文件已变化，请重新预览。');
        }else{
            preview=null;marked.clear();readToken++;controls();
            dlg.querySelector('.pr-layout').hidden=true;
            for(const b of dlg.querySelectorAll('button:not([data-act="close"])'))b.disabled=true;
            say('结果未确认，请核对施工记录和磁盘，勿重复写入。'+(result?.message||''));
        }
    }
    function back(){const n=preview.rows[pos].nodeId;preview=null;pos=nodes.findIndex(x=>x.id===n);files();void select(pos);say('调整选择后重新预览。');}
    dlg.addEventListener('change',ev=>{
        if(busy||preview)return;
        const input=ev.target;
        if(input===$('#pr-all input')){marked.clear();if(input.checked)nodes.filter(eligible).forEach(n=>marked.add(n.id));files();}
        else if(input.matches('[data-check]')){const id=nodes[input.dataset.check].id;if(input.checked)marked.add(id);else marked.delete(id);controls();}
        say(`已选 ${marked.size} 份 · 预览不会写入文件。`);
    });
    dlg.addEventListener('click',ev=>{
        const b=ev.target.closest('button');if(!b||busy||b.disabled)return;
        if(b.dataset.mode){mode=b.dataset.mode;if(detail||preview)render();return;}
        if(b.dataset.pos!==undefined){void select(Number(b.dataset.pos));return;}
        switch(b.dataset.act){
            case 'close':dlg.close();break;
            case 'detail':if(detail&&open()){const id=detail.node.id;dlg.close();void openNode(id);}break;
            case 'prev':void page(index-1);break;
            case 'next':void page(index+1);break;
            case 'preview':void previewGroup().catch(err=>say(err.message));break;
            case 'back':back();break;
            case 'write':void commit().catch(err=>say(err.message));break;
        }
    });
    dlg.addEventListener('keydown',ev=>{
        if(ev.key==='Escape')ev.stopPropagation();
        if(busy||preview||ev.ctrlKey||ev.altKey||ev.metaKey||ev.target.matches('input,textarea,select,[contenteditable]'))return;
        if(['j','k'].includes(ev.key.toLowerCase())){ev.preventDefault();void page(index+(ev.key.toLowerCase()==='j'?1:-1));}
    });
    dlg.addEventListener('cancel',ev=>{if(busy)ev.preventDefault();});
    dlg.addEventListener('close',()=>{readToken++;dlg.remove();},{once:true});
    dlg.showModal();void page(index);
}
