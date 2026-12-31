import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {undoSource,UNDO} from '../../shared/forge-restore.mjs';
import {undoText} from './forge-undo-text.mjs';
const require=createRequire(import.meta.url);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const display=bytes=>({text:new TextDecoder('utf-8',{fatal:true}).decode(bytes),size:bytes.length});
const unsupported='当前工程服务不支持精确撤销，请升级后再试。未执行整份恢复。';
const reject=message=>({status:'planningRejected',message});

// Called on the profile writer queue. Only server-generated paths, snapshots and edits
// go into the service. Do not retain file bodies while a human reads the preview.
export async function planEdit({pf,serviceDir,invoke},detail,p,signal){
    const {projectId,nodeId,requestId}=p;
    const {sourceBefore,sourceAfter,file}=undoSource(detail,p);
    if(p.file!==file||p.sourceBefore!==sourceBefore||p.sourceAfter!==sourceAfter)throw Error('历史记录已变化，请重新打开。');
    const {project}=await pf.gui.getProject(projectId);
    if(project?.id!==projectId||project.deleted_at||project.rootInfo?.writable!==true)throw Error('工程已不可写。');
    const store=pf.ensureRuntime?.()?.store;
    if(!store?.getBlob||!store.nodesAfter||!store.client?.request||(await store.info()).serviceSchemaVersion!==5)throw Error(unsupported);
    const {resolveWorkspacePath}=require('../../services/sourceService.js');
    const {abs}=resolveWorkspacePath(project.rootInfo.root,file);
    const stat=await lstat(abs).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if(!stat?.isFile())return reject('文件已移走、删除或不再是普通文件。');
    if(stat.size>2*1024*1024) return reject('当前文本超出精确预览范围。');
    const disk=await readFile(abs),expectedHash=digest(disk);
    if(!p.dryRun && p.expectedHash!==expectedHash)return {status:'conflict'};
    if(expectedHash===sourceBefore)return {status:'noop'};
    if(detail.laterChanges){
        const later=await store.nodesAfter(projectId,nodeId,file);
        if(later.some(n=>['move','create','delete'].includes(n.op)||n.before_hash===null||n.after_hash===null))return reject('记录之后文件被移动、删除或重建，请核对文件身份。');
    }
    const raw=async hash=>{
        const bytes=await store.getBlob(hash);
        if(!bytes||digest(bytes)!==hash)throw Error('历史原始快照不完整，未执行撤销。');
        return bytes;
    };
    const before=await raw(sourceBefore),after=await raw(sourceAfter);
    const candidate=undoText(before,after,disk),targetHash=digest(candidate);
    if(targetHash===expectedHash)return {status:'noop'};
    if(!p.dryRun&&p.targetHash!==targetHash)return {status:'conflict'};
    const reason=`只撤销 n${nodeId} · ${file}${p.reason?' · '+p.reason:''}`.slice(0,500);
    const preview={status:'dryRun',mode:UNDO,sourceBefore,sourceAfter,file,expectedHash,targetHash,conflicts:[],
        changes:[{filePath:file,beforeHash:expectedHash,afterHash:targetHash}]};
    if(p.dryRun){preview.current=display(disk);preview.candidate=display(candidate);}
    signal.throwIfAborted();
    return {preview,disk,candidate,reason};
}
export function asEdit({preview:{file,expectedHash},disk,candidate}){
    const body=buf=>display(buf).text.replace(/\r\n/g,'\n').replace(/\n$/,'');
    return {path:file,expectedHash,edits:[{lines:`1-${body(disk).split('\n').length}`,content:body(candidate)}],revertOnSyntaxError:true};
}
export async function undoEdit(backend,detail,p,signal){
    const plan=await planEdit(backend,detail,p,signal);
    if (!plan.preview) return plan;
    const {preview,reason}=plan,{file,expectedHash,targetHash,sourceAfter}=preview;
    const {projectId,nodeId,requestId}=p,{pf,serviceDir,invoke}=backend;
    const store=pf.ensureRuntime().store;
    // Only the byte-identical post-image can use the existing snapshot path.
    if(expectedHash===sourceAfter){
        const r=await pf.gui.revertFileChange({projectId,nodeId,signature:p.signature,reason,mode:'before',force:false,dryRun:!!p.dryRun,expectedHash});
        if(!p.dryRun)return {...r,mode:UNDO,requestId};
        const f=r?.changes?.[0];
        if(r?.status!=='dryRun'||r.review?.syntaxRejected||r.conflicts?.length||r.changes?.length!==1||f.filePath!==file||f.beforeHash!==sourceAfter||f.afterHash!==targetHash)return reject('原始快照未通过预检，请重新核对。');
        return preview;
    }
    // The editor may normalize line endings or indentation. Require its dry run to
    // reproduce the computed bytes exactly before allowing the same versioned edit.
    const {buildBatchEditRequest}=require(join(serviceDir,'nativeEdit.js'));
    if(typeof buildBatchEditRequest!=='function')throw Error(unsupported);
    const args={command:'EditCode',projectId,maid:p.signature,reason,files:[asEdit(plan)]};
    const req=buildBatchEditRequest({projectId,reason,maid:p.signature,operationId:randomUUID()},{...args,dryRun:true});
    if(req.method!=='edit.execute'||req.params.dryRun!==true||req.params.files[0]?.expectedHash!==expectedHash)throw Error(unsupported);
    const dry=await store.client.request(req.method,req.params);
    if(dry?.review?.syntaxRejected||dry?.status==='syntaxRejected')return {status:'syntaxRejected'};
    const f=dry?.files?.[0];
    if(dry?.dryRun!==true||dry.status!=='ok'||dry.files?.length!==1||f.filePath!==file||f.beforeHash!==expectedHash||f.afterHash!==targetHash)return reject('未通过原生预检，或生成的字节与预览不一致。未写入。');
    if(p.dryRun)return preview;
    signal.throwIfAborted();
    const ret=await invoke({...args,operationId:`pf-${requestId}`},signal);
    const d=ret?.details;
    if(ret?.isError||ret?.success===false||d?.command!=='EditCode'||d.projectId!==projectId||d.operationId!==`pf-${requestId}`)return {status:'unknown'};
    return {mode:UNDO,requestId,status:d.status,review:d.review,batchId:d.batchId,nodeId:d.nodeIds?.[0],files:d.files,operationId:d.operationId};
}
