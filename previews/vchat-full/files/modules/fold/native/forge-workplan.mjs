// Fallback for Forge installations that do not provide getHome/updateHome.
// One table in the host-owned database. No connection or schema change on idle startup.
import { DatabaseSync } from 'node:sqlite';

const fields = new Set(['目标','当前工作','已定要求','尚未处理','待用户回应','路线','暂缓','已否定']);
export function openWorkplan(dbPath, gui) {
    let db;
    const identity = p => JSON.stringify([p.id, p.created_at ?? null]);
    function connect() {
        if (db) return db;
        const next = new DatabaseSync(dbPath, { timeout: 500 });
        try {
            next.exec(`CREATE TABLE IF NOT EXISTS threadfold_workplan_v1 (
                scope TEXT NOT NULL, section TEXT NOT NULL, body TEXT NOT NULL,
                revision INTEGER NOT NULL, PRIMARY KEY(scope,section))`);
            db = next;
            return db;
        } catch (error) { next.close(); throw error; }
    }
    function snapshot(p) {
        const sections = {}, versions = {};
        for (const row of connect().prepare('SELECT section, body, revision FROM threadfold_workplan_v1 WHERE scope=?').all(identity(p))) {
            if (!fields.has(row.section)) continue;
            sections[row.section] = row.body;
            versions[row.section] = row.revision;
        }
        return { sections, versions, current: sections['当前工作'] || '', mainTopicIds: [], versioned: true };
    }
    async function project(id) {
        if (typeof id !== 'string' || !id) throw Error('缺少工程标识');
        const p = (await gui.getProject(id))?.project;
        if (!p || p.id !== id) throw Error('工程不可用');
        return p;
    }
    async function updateHome(id, key, content, expected) {
        if (!fields.has(key) || typeof content !== 'string' || Buffer.byteLength(content) > 32768 ||
            !Number.isSafeInteger(expected) || expected < 0) throw Error('请检查计划栏目、版本和内容长度（每节最多 32 KB）');
        const p = await project(id);
        if (p.deleted_at || p.rootInfo?.writable !== true) throw Error('该工程不可写');
        const store = connect();
        // The comparison and write are one statement, including first-writer wins.
        const result = expected === 0
            ? store.prepare('INSERT INTO threadfold_workplan_v1 VALUES(?,?,?,1) ON CONFLICT(scope,section) DO NOTHING').run(identity(p),key,content)
            : store.prepare('UPDATE threadfold_workplan_v1 SET body=?,revision=revision+1 WHERE scope=? AND section=? AND revision=?').run(content,identity(p),key,expected);
        if (result.changes !== 1) throw Error('本节已被其他窗口修改。请复制草稿，取消并刷新后再合并。');
        return snapshot(p);
    }
    function summaries(rows) {
        if (!Array.isArray(rows) || !rows.length) return rows;
        const query = connect().prepare("SELECT scope, section, substr(body,1,160) AS text FROM threadfold_workplan_v1 WHERE section IN ('当前工作','待用户回应')");
        const current = new Map();
        for (const {scope,section,text} of query.all()) {
            if (!current.has(scope)) current.set(scope,{});
            current.get(scope)[section === '当前工作' ? 'current' : 'awaiting'] = text;
        }
        return rows.map(row => {
            const value = current.get(identity(row));
            return value ? { ...row, home: { mainTopicIds: [], ...row.home, ...value } } : row;
        });
    }
    return { snapshot, getHome: async id => snapshot(await project(id)), updateHome, summaries,
        close() { db?.close(); db = undefined; } };
}
