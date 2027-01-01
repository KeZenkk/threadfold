import {createRequire} from 'node:module';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {selection,manifest,matches,confirmed} from '../../shared/forge-group.mjs';
import {undoSource,UNDO} from '../../shared/forge-restore.mjs';
import {planEdit,asEdit} from './forge-undo.mjs';
const require=createRequire(import.meta.url);
const conflict=()=>({status:'conflict',message:'文件或历史已变化，请重新预览。'});
const refusal=message=>({status:'planningRejected',message});

// Caller serializes with all human and agent writes. Never take file paths or text from the UI.
export async function undoGroup(backend,p,signal){
    const {projectId,batchId,ids,signature}=selection(p);
    const {pf,serviceDir,invoke}=backend;
    const {requestId,dryRun}=p;
    const expected=dryRun?null:manifest(p.rows,ids);
    const rows=[],files=[],errors=[];
    let bytes=0;
    for(const nodeId of ids){
        signal.throwIfAborted();
        const detail=await pf.gui.getNodeDetail(projectId,nodeId);
        if(detail?.node?.batch_id!==batchId||detail.node.project_id!==projectId) return refusal('记录不属于选中工程及批次。');
        const base={nodeId,projectId,signature,mode:UNDO,dryRun};
        const src=undoSource(detail,base);
        const prior=expected?.[ids.indexOf(nodeId)];
        if(prior&&Object.keys(src).some(k=>src[k]!==prior[k]))return conflict();
        let plan;
        try { plan=await planEdit(backend,detail,{...base,...src,expectedHash:prior?.expectedHash,targetHash:prior?.targetHash},signal); }
        catch(e){signal.throwIfAborted();errors.push(`${src.file}：${e.message}`);continue;}
        if(!plan.preview){
            if(plan.status==='conflict')return conflict();
            errors.push(`${src.file}：${plan.status==='noop'?'已经是目标内容，请取消勾选':plan.message||'无法核对'}`);continue;
        }
        bytes+=plan.disk.length+plan.candidate.length;
        if(bytes>8*1024*1024)return refusal('本次预览总量超过 8 MiB，请减少选择。');
        rows.push({nodeId,...plan.preview});files.push(asEdit(plan));
    }
    if(errors.length)return refusal(errors.join('\n'));
    const checked=manifest(rows,ids);
    if(expected&&JSON.stringify(expected)!==JSON.stringify(checked))return conflict();
    const reason=`撤销 b${batchId} 中选定的 ${files.length} 份编辑：${ids.map(n=>'n'+n).join(',')}`.slice(0,500);
    const args={command:'EditCode',projectId,maid:signature,reason,files,mode:'atomic',revertOnSyntaxError:true};
    const {buildBatchEditRequest}=require(join(serviceDir,'nativeEdit.js'));
    const req=buildBatchEditRequest({projectId,reason,maid:signature,operationId:randomUUID()},{...args,dryRun:true});
    if(req?.method!=='edit.execute'||req.params.dryRun!==true||req.params.files?.length!==files.length||files.some((f,i)=>req.params.files[i].expectedHash!==f.expectedHash))return refusal('内核不支持逐文件版本保护。');
    const dry=await pf.ensureRuntime().store.client.request(req.method,req.params);
    if(dry?.status==='syntaxRejected'||dry?.review?.syntaxRejected)return refusal('语法预检不通过。');
    if(dry?.status!=='ok'||dry.dryRun!==true||!matches(dry.files,checked))return refusal('原生批量预检未通过或文件格式无法逐字节保留。');
    if(dryRun)return {status:'dryRun',requestId,rows};
    signal.throwIfAborted();
    const ret=await invoke({...args,operationId:'pf-'+requestId},signal);
    const d=ret?.details, result={status:d?.status,batchId:d?.batchId,files:d?.files,projectId:d?.projectId,operationId:d?.operationId,requestId};
    if(ret?.isError||ret?.success===false||d?.command!=='EditCode'||d.review?.syntaxRejected||!confirmed(result,p))return {status:'unknown'};
    return result;
}
