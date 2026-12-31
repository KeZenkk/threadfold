// Shared by both renderers, desktop IPC and the Forge host. Never derive bytes from display text.
export const isVersion = v => v === null || (typeof v === 'string' && /^[a-f0-9]{64}$/.test(v));
export function requireMode(mode) {
    if (mode !== 'before' && mode !== 'after') throw Error('整文件恢复预检需要明确模式，请选择改动前或改动后。');
}
export function snapshot(detail, mode) {
    requireMode(mode);
    const node = detail?.node, hash = node?.[mode + '_hash'], part = detail?.[mode];
    if (!isVersion(hash) || !part || part.exists !== (hash !== null)) return null;
    // A missing blob is never a deletion. Only an explicit absence on a lifecycle node qualifies.
    if (hash === null) {
        const other = node[mode === 'before' ? 'after_hash' : 'before_hash'];
        const lifecycle = mode === 'before' ? 'create' : 'delete';
        if (!other || !isVersion(other) || ![lifecycle,'rollback','external','move'].includes(node.op)) return null;
    }
    return {hash,part};
}
export const missing = '历史快照缺失或不完整，不能把读取失败当作删除文件。';
export function targetOf(detail, base) {
    const n = detail?.node;
    if (!n?.file_path || n.id !== base.nodeId || (n.project_id != null && n.project_id !== base.projectId)) throw Error('记录不属于当前工程，请重新打开。');
    const snap = snapshot(detail, base.mode);
    if (!snap) throw Error(missing);
    return {file:n.file_path, targetHash:snap.hash};
}
export const UNDO='undo-edit-v1';
export function canUndo(detail) {
    return ['edit','rollback'].includes(detail?.node?.op) && ['before','after'].every(k=>{
        const s=snapshot(detail,k);
        return !!s?.hash && !s.part.binary && !s.part.truncated;
    });
}
export function undoSource(detail,base) {
    if(!canUndo(detail))throw Error('只撤这次需要同一文件两份完整文本快照。');
    const {file,targetHash:sourceBefore}=targetOf(detail,{...base,mode:'before'});
    return {file,sourceBefore,sourceAfter:detail.node.after_hash};
}
export function validateRequest(p,undo=false) {
    if(undo){
        if(p?.mode!==UNDO||p.force||!p.file||!p.sourceBefore||!p.sourceAfter||!isVersion(p.sourceBefore)||!isVersion(p.sourceAfter))throw Error('选择性撤销模式或快照信息不完整。');
        if(!p.dryRun&&(!p.targetHash||!p.expectedHash||!isVersion(p.targetHash)))throw Error('缺少已核对的撤销版本。');
    }else requireMode(p?.mode);
    if (typeof p.projectId !== 'string' || !p.projectId.trim() || !Number.isSafeInteger(p.nodeId) || p.nodeId < 1) throw Error('缺少有效的工程或文件记录。');
    if (typeof p.signature !== 'string' || !p.signature.trim()) throw Error('恢复需要署名。');
    if (p.dryRun !== undefined && typeof p.dryRun !== 'boolean') throw Error('预览参数无效。');
    if (p.force !== undefined && typeof p.force !== 'boolean') throw Error('覆盖确认无效。');
    if (p.dryRun === true) {
        if (p.force) throw Error('预览不能跳过冲突检查。');
    } else if (!isVersion(p.expectedHash)) throw Error('缺少有效的文件预览版本，请重新核对。');
}
export function checkPlan(plan, base) {
    const change = plan?.changes?.[0];
    if(base.mode===UNDO && (plan?.status!=='dryRun'||plan.conflicts?.length!==0||!plan.expectedHash||!base.targetHash||
        plan.sourceBefore!==base.sourceBefore||plan.sourceAfter!==base.sourceAfter||plan.targetHash!==base.targetHash||
        typeof plan.current?.text!=='string'||typeof plan.candidate?.text!=='string'))throw Error('未取得完整撤销预览。');
    if (!['dryRun','conflict'].includes(plan?.status) || !Array.isArray(plan.conflicts) ||
        (plan.status === 'conflict' && !plan.conflicts.length) || plan.review?.syntaxRejected ||
        !isVersion(plan.expectedHash) || !isVersion(base.targetHash) || plan.mode !== base.mode ||
        plan.file !== base.file || !Array.isArray(plan.changes) || plan.changes.length !== 1 ||
        change?.filePath !== base.file || change.beforeHash !== plan.expectedHash || change.afterHash !== base.targetHash) {
        throw Error('没有取得一致的文件版本和恢复目标，请重新预览。');
    }
}
export function committed(result, request) {
    if (result?.status !== 'ok' || !Number.isSafeInteger(result.batchId) || result.batchId < 1 ||
        result.review?.syntaxRejected || result.success === false || !Array.isArray(result.files) || result.files.length !== 1) return false;
    const f = result.files[0];
    const selective=request.mode===UNDO;
    if(selective && (result.mode!==UNDO || result.requestId!==request.requestId || !request.expectedHash || !request.targetHash))return false;
    return f?.op === (selective && request.expectedHash!==request.sourceAfter ? 'edit':'rollback') && f.filePath === request.file && isVersion(f.beforeHash) && isVersion(f.afterHash) &&
        f.beforeHash === request.expectedHash && f.afterHash === request.targetHash && f.beforeHash !== f.afterHash;
}
export function outcome(result, request) {
    if (committed(result, request)) return {kind:'success',text:`${request.mode===UNDO?'已撤销这次修改':'已恢复整份文件'}：${request.file} · 批次 b${result.batchId}`};
    switch (result?.status) {
        case 'noop': case 'unchanged': return {kind:'noop',text:'磁盘内容已经是目标状态，无需写入。'};
        case 'conflict': return {kind:'conflict',text:'文件在核对期间发生变化，未覆盖。请重新预览。'};
        case 'syntaxRejected': return {kind:'rejected',text:'语法检查未通过，未恢复。'+(result.message || '')};
        case 'planningRejected': return {kind:'rejected',text:'恢复计划未通过，未写入。'+(result.message || '')};
        default: return {kind:'unknown',text:'尚未确认写入结果。请先核对文件和施工记录，不要直接重试。'};
    }
}
