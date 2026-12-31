import {isVersion} from './forge-restore.mjs';
const id=n=>Number.isSafeInteger(n)&&n>0;
export function selection(p) {
    if(typeof p?.projectId!=='string'||!p.projectId.trim()||!id(p.batchId)||!Array.isArray(p.ids)||!p.ids.length||p.ids.length>64||!p.ids.every(id)||new Set(p.ids).size!==p.ids.length||typeof p.signature!=='string'||!p.signature.trim()||p.signature.length>100||typeof p.dryRun!=='boolean') throw Error('请在同一批中选择 1–64 份文件并填写署名。');
    return {projectId:p.projectId,batchId:p.batchId,ids:[...p.ids].sort((a,b)=>a-b),signature:p.signature.trim()};
}
export function manifest(rows,ids) {
    if(!Array.isArray(rows)||rows.length!==ids.length||new Set(rows.map(r=>r.file)).size!==ids.length)throw Error('文件清单不完整或重复。');
    return rows.map(({nodeId,file,sourceBefore,sourceAfter,expectedHash,targetHash},i)=>{
        if(nodeId!==ids[i]||typeof file!=='string'||!file||![sourceBefore,sourceAfter,expectedHash,targetHash].every(h=>h&&isVersion(h))||expectedHash===targetHash)throw Error('预览清单版本不一致。');
        return {nodeId,file,sourceBefore,sourceAfter,expectedHash,targetHash};
    });
}
export function matches(files,rows,write=false){
    if(!Array.isArray(files)||!rows?.length||files.length!==rows.length)return false;
    const byPath=new Map(files.map(f=>[f?.filePath,f]));
    return rows.every(r=>{const f=byPath.get(r.file);return !!f&&(!write||f.op==='edit')&&f.beforeHash===r.expectedHash&&f.afterHash===r.targetHash;});
}
export function confirmed(r,p){
    return r?.status==='ok'&&r.requestId===p.requestId&&r.operationId==='pf-'+p.requestId&&r.projectId===p.projectId&&id(r.batchId)&&matches(r.files,p.rows,true);
}
