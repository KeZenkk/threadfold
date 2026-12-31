import {checkPlan,missing,outcome,snapshot,targetOf,undoSource,canUndo,UNDO} from '../shared/forge-restore.mjs';
import {computeLineDiff} from './line-diff.js';
export {missing,snapshot,canUndo,UNDO};

function impact(detail,base,plan) {
    const undo=base.mode===UNDO;
    const target=undo?plan.candidate:detail[base.mode];
    const current=plan.expectedHash===null ? {text:'',size:0} : plan.current ??
        ['before','after'].map(k=>snapshot(detail,k)).find(s=>s?.hash===plan.expectedHash)?.part;
    const action=undo?'只撤销这次修改':base.targetHash===null ? '删除整份文件' : plan.expectedHash===null ? '重建整份文件' : '覆盖整份文件';
    const desc=(part,hash)=>hash===null?'不存在':`${part?.size==null?'':`${part.size} B · `}${hash.slice(0,12)}`;
    const versions=`当前 ${desc(current,plan.expectedHash)} → 恢复后 ${desc(target,base.targetHash)}`;
    let summary='',diff='';
    if (!current) summary='旧服务未提供当前文件正文，仅显示版本。';
    else if (current.binary || target.binary) summary='二进制文件，仅显示版本和大小。';
    else if (current.truncated || target.truncated) summary='文件过大，不以截断内容计算差异。';
    else if (current.encodingError || [current.text,target.text].some(s=>typeof s!=='string'||s.includes('\uFFFD'))) summary='编码不明确，仅显示版本。';
    else {
        try {
            const result=computeLineDiff(current.text,target.text);
            const rows=result.rows.filter(r=>r.type!=='same');
            summary=rows.length ? `当前 → 恢复后：+${result.addedCount} / −${result.deletedCount} 行${result.approximate?'（近似）':''}` : '可见文本相同；文件存在状态、编码或行尾可能不同。';
            diff=rows.slice(0,80).map(r=>`${r.type==='add'?'+':'−'} ${r.oldLine??r.newLine}  ${r.text.slice(0,300)}${r.text.length>300?'…':''}`).join('\n');
            if (rows.length>80) summary+='（仅列前 80 行）';
        } catch(error) {
            if (!(error instanceof RangeError)) throw error;
            summary='超出可显示的差异范围，仅核对版本。';
        }
    }
    if(undo)return {title:`只撤销 n${base.nodeId} 的修改`,action,versions,summary,diff,
        warning:plan.expectedHash===base.sourceAfter?'当前文件仍是本次改动后的版本。':'将保留可分离的后续改动。请核对预览，文本不冲突不代表逻辑一定兼容。',
        conflicts:[],confirm:'确认撤销这次修改'};
    const when=base.mode==='before'?'改动前':'改动后';
    const conflict=plan.conflicts.length>0;
    return {title:`恢复整份文件到 n${base.nodeId} ${when}`,action,versions,summary,diff,
        warning:conflict?'此文件另有改动。继续会覆盖当前版本，不保留后续修改。':'这是整份恢复，不是只撤销几行。',
        conflicts:plan.conflicts,confirm:(conflict?'仍要':'确认')+action};
}

// Both UIs own their dialog and lifecycle; only this function can send the second request.
export async function restoreFile({api,detail,base,isCurrent,confirm,notify,busyFile=()=>false}) {
    let sent=false;
    try {
        if (!isCurrent()) return;
        const undo=base.mode===UNDO;
        if(undo&&typeof api.projectForgeUndoEdit!=='function')throw Error('当前客户端不支持只撤这次，请更新后重试。');
        const send=p=>undo?api.projectForgeUndoEdit(p):api.projectForgeRevertFile(p);
        const request={...base,...(undo?undoSource(detail,base):targetOf(detail,base))};
        if (busyFile(request.file)) throw Error('目标文件有未保存的编辑，请先处理该文件的草稿。');
        const pre=await send({...request,dryRun:true});
        if (!isCurrent()) return;
        if (pre?.success!==true) throw Error(pre?.error || '没有收到预检结果');
        const plan=pre.data;
        if (!['dryRun','conflict'].includes(plan?.status)) {
            const info=outcome(plan,request);
            if (!['noop','rejected'].includes(info.kind)) throw Error('预检结果不明确，请重新读取。');
            notify(info.text,info.kind==='noop'?'info':'error');return;
        }
        if(undo){
            if(!plan.requestId)throw Error('未取得撤销预览编号。');
            request.targetHash=plan.targetHash;
        }
        checkPlan(plan,request);
        const commit={...request,requestId:plan.requestId,expectedHash:plan.expectedHash,force:plan.conflicts.length>0};
        if (!await confirm(impact(detail,request,plan)) || !isCurrent()) return;
        if (busyFile(request.file)) throw Error('目标文件已有未保存的编辑，请先处理草稿。');
        sent=true;
        const res=await send(commit);
        if (!isCurrent()) return;
        if (res?.success!==true) throw Error(res?.error || '服务没有返回确认');
        const info=outcome(res.data,commit);
        notify(info.text+(info.kind==='unknown'&&res.data?.message?' '+res.data.message:''),info.kind==='noop'?'info':info.kind==='success'?'success':'error');
        if (info.kind==='success') return res.data;
    } catch(error) {
        if (isCurrent()) notify((sent?'恢复结果未确认，请先核对文件和记录，不要直接重试。':'恢复预检未完成：')+error.message,'error');
    }
}
