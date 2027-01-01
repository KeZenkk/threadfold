import { createHash } from 'node:crypto';

// Issue the revision with the exact list the human read. A stale form cannot
// silently overwrite a Pi edit, even if rows were removed and renumbered.
export function boardRevision({ project, todos }) {
    if (!project?.id || !Array.isArray(todos)) return null;
    const rows = todos.map(t => [t.id,t.seq,t.title,t.note,t.status,t.updated_by,t.updated_at]);
    const identity = [project.id,project.created_at,project.rootInfo?.root,project.status,rows];
    return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

// Binds the visible report to the exact project snapshot. Check inside the
// profile writer queue, shared with agent mutations and human edits.
export function reviewRevision(detail) {
    const p = detail?.project;
    if (!p || p.status !== 'review' || p.deleted_at) return null;
    const fields = [boardRevision(detail), p.name, p.updated_at, p.report_by, p.report, p.stats?.nodeCount, p.stats?.lastAt];
    return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export async function acceptReviewed(gui, id, signature, expected) {
    if (typeof id !== 'string' || !id || typeof expected !== 'string' || !expected) throw Error('请打开最新报告后再确认验收。');
    const detail = await gui.getProject(id);
    if (detail?.project?.id !== id || expected !== reviewRevision(detail)) throw Error('报告或工程已更新，请刷新并重新核对后再验收。');
    return gui.acceptProject(id, signature);
}

const states = new Set(['doing','pending','done','blocked']);
function text(value, max, label) {
    if (typeof value !== 'string' || !value.trim() || value.length > max || Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) throw Error('请检查'+label+'（单行，最多 '+max+' 字）');
    return value.trim();
}

// Called only inside the same queue as the agent, not from renderer payloads directly.
export async function changeBoardTask({gui,invoke,signal}, request) {
    const {projectId,revision,signature,op,seq} = request ?? {};
    const id = text(projectId,128,'工程编号');
    const maid = text(signature,100,'署名');
    const detail = await gui.getProject(id);
    const project = detail?.project;
    if (!project || project.id !== id || project.deleted_at || project.rootInfo?.writable !== true) throw Error('工程只读或已不可用');
    if (!revision || revision !== boardRevision(detail)) throw Error('任务已被其他窗口或助手修改，请刷新后核对再保存。');
    const args = {command:'UpdateTodos',projectId:id,maid};
    if (op === 'add') {
        // Array form keeps punctuation (including commas) inside one task.
        args.add = [text(request.title,300,'任务名')];
    } else {
        if (!Number.isSafeInteger(seq) || seq < 1 || !detail.todos.some(t => t.seq === seq)) throw Error('找不到待修改的任务');
        if (op === 'remove') {
            args.remove = String(seq);
        } else if (op === 'edit') {
            args.seq = seq;
            args.title = text(request.title,300,'任务名');
            if (typeof request.note !== 'string' || request.note.length > 4096 || request.note.includes('\0')) throw Error('备注最多 4096 字');
            args.note = request.note.trim();
        } else if (op === 'status' && states.has(request.status)) {
            args[request.status] = String(seq);
        } else throw Error('不支持的任务操作');
    }
    signal.throwIfAborted();
    const ret = await invoke(args,signal);
    const rows = ret?.details?.todos;
    if (op === 'remove') {
        // Removal returns the remaining list, not the removed row. Never retry a stale sequence number.
        const keep = new Set(detail.todos.filter(t => t.seq !== seq).map(t => t.id));
        if (ret?.isError || ret?.success === false || ret?.details?.command !== 'UpdateTodos' ||
            !Array.isArray(rows) || rows.length !== detail.todos.length - 1 ||
            rows.some(t => t.project_id !== id || !keep.delete(t.id)) || keep.size) {
            throw Error('无法确认删除结果，请刷新任务清单核对。');
        }
        return { projectId:id, seq, removed:true };
    }
    const updated = Array.isArray(rows) && rows.find(r => r.project_id === id && (op === 'add' ? !detail.todos.some(t => t.seq === r.seq) : r.seq === seq));
    if (ret?.isError || ret?.success === false || ret?.details?.command !== 'UpdateTodos' || !updated ||
        (op === 'status' ? updated.status !== request.status : updated.title !== (args.title ?? args.add[0])) ||
        (op === 'edit' && (updated.note ?? '') !== args.note)) throw Error('未能确认任务结果，请刷新核对，不要重复提交。');
    return { projectId:id, seq:updated.seq };
}
