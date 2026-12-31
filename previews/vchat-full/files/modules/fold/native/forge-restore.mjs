import {createHash} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {validateRequest,checkPlan,targetOf,committed} from '../../shared/forge-restore.mjs';
const require=createRequire(import.meta.url);
const unknown=()=>({status:'unknown'});

// The original Rust plan is authoritative. The extra text is for display only.
async function currentForPreview(gui,detail,plan) {
    const expected=plan.expectedHash;
    if (expected===null || [detail.node.before_hash,detail.node.after_hash].includes(expected)) return;
    const {project}=await gui.getProject(detail.node.project_id);
    if (!project?.rootInfo?.writable || project.deleted_at) throw Error('工程当前不可写。');
    const {resolveWorkspacePath}=require('../../services/sourceService.js');
    const {abs}=resolveWorkspacePath(project.rootInfo.root,detail.node.file_path);
    const st=await lstat(abs);
    if (!st.isFile()) throw Error('目标不是普通文件，请重新核对。');
    if (st.size>2*1024*1024) return {truncated:true,size:st.size};
    const bytes=await readFile(abs);
    if (createHash('sha256').update(bytes).digest('hex')!==expected) throw Error('文件在预览时已改变，请重新预览。');
    const size=bytes.length;
    if (bytes.subarray(0,8000).includes(0)) return {binary:true,size};
    try { return {text:new TextDecoder('utf-8',{fatal:true}).decode(bytes),size}; }
    catch (error) { if (!(error instanceof TypeError)) throw error; return {encodingError:true,size}; }
}

// Runs on the same queue as agent writes. Retain only compact receipts, never file bodies.
export function createRestoreService(gui,backend) {
    const receipts=new Map();
    function lookup(id) { return receipts.get(id)?.result ?? unknown(); }
    async function run(p,undo=false,signal) {
        validateRequest(p,undo);
        const id=p.requestId;
        if (typeof id!=='string'||!/^[-a-f0-9]{36}$/.test(id)) throw Error('请更新客户端并重新预览。');
        const identity=JSON.stringify([p.projectId,p.nodeId,p.mode,p.file,p.expectedHash,p.targetHash,p.force,p.sourceBefore,p.sourceAfter]);
        if (!p.dryRun && receipts.has(id)) {
            const prior=receipts.get(id);
            if (identity!==prior.identity) throw Error('该请求已用于其他恢复操作。');
            return prior.result;
        }
        const detail=await gui.getNodeDetail(p.projectId,p.nodeId);
        if (undo && p.dryRun) return (await import('./forge-undo.mjs')).undoEdit(backend,detail,p,signal);
        if(!undo){
            const {file,targetHash}=targetOf(detail,p);
            if (file!==p.file || targetHash!==p.targetHash) throw Error('历史目标已改变，请重新打开。');
        }
        if (p.dryRun) {
            const plan=await gui.revertFileChange(p);
            if (['dryRun','conflict'].includes(plan?.status)) {
                checkPlan(plan,p);
                const current=await currentForPreview(gui,detail,plan);
                if (current) plan.current=current;
            }
            return plan;
        }
        if (receipts.size>=128) receipts.delete(receipts.keys().next().value);
        const entry={identity,result:unknown()};
        receipts.set(id,entry);
        const result=undo?await (await import('./forge-undo.mjs')).undoEdit(backend,detail,p,signal):await gui.revertFileChange(p);
        const {status,batchId,maid,operationId,message}=result;
        entry.result={status,batchId,maid,operationId,message,mode:result.mode,requestId:result.requestId,nodeId:result.nodeId,files:committed(result,p)?result.files:undefined};
        return result;
    }
    async function group(p,signal){
        const {undoGroup}=await import('./forge-group.mjs');
        const id=p.requestId;
        if(typeof id!=='string'||!/^[-a-f0-9]{36}$/.test(id))throw Error('撤销编号无效');
        if(p.dryRun===true)return undoGroup(backend,p,signal);
        const identity=JSON.stringify(p);
        const prior=receipts.get(id);
        if(prior){if(prior.identity!==identity)throw Error('撤销编号已使用');return prior.result;}
        if(receipts.size>=128)receipts.delete(receipts.keys().next().value);
        const entry={identity,result:unknown()};receipts.set(id,entry);
        entry.result=await undoGroup(backend,p,signal);
        return entry.result;
    }
    return {run,lookup,group};
}
