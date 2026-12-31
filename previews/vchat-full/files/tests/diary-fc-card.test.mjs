import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { createHostedToolCallCard, renderHostedAssistantSegments } from '../modules/renderer/hostedToolCallRendering.js';
import { createToolPresentation } from '../modules/renderer/toolPresentation.js';
import { createLiveCalls } from '../modules/renderer/liveFcCards.js';

const npmMarked = createRequire(import.meta.url)('marked');
const { marked } = npmMarked;

function makeDoc(t, { theme = 'dark', themeAttr = true } = {}) {
    const cls = theme === 'light' ? ' class="light-theme"' : '';
    const attr = themeAttr ? ` data-vcp-theme="${theme}"` : '';
    const dom = new JSDOM(`<!doctype html><html data-ui-mode="next"><body${cls}${attr}><div class="chat-messages"><article class="message-item" data-message-id="m1"><div class="md-content"></div></article></div></body></html>`);
    t.after(() => dom.window.close());
    dom.window.marked = marked;
    const doc = dom.window.document;
    const root = doc.querySelector('article');
    return { dom, window: dom.window, doc, root, content: root.querySelector('.md-content') };
}

// Read visible line breaks faithfully (<br> and block boundaries are line breaks, textContent alone drops <br>).
function linesOf(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    clone.querySelectorAll('p, div').forEach(block => block.after('\n'));
    return (clone.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}

const createCall = (id, args, extra = {}) => ({
    id,
    type: 'function',
    function: { name: 'diary_create', arguments: JSON.stringify(args) },
    foldStatus: 'ok',
    ...extra,
});
const updateCall = (id, args, extra = {}) => ({
    id,
    type: 'function',
    function: { name: 'diary_update', arguments: JSON.stringify(args) },
    foldStatus: 'ok',
    ...extra,
});

for (const history of [false, true]) {
    for (const theme of ['light', 'dark']) {
        test(`diary_create renders native VCP diary card in ${history ? 'history HTML' : 'live DOM'} (${theme})`, t => {
            const { doc, content } = makeDoc(t, { theme });
            const calls = [createCall('c1', {
                maid: '溟月', folder: '溟月的开发', Date: '2027-01-01', fileName: '跨年日记',
                Content: '**第一段**\n第二行\n\n第二段 <script>window.x=1</script>',
                Tag: '折页, 新年',
            }, {
                foldDiary: { fileName: '2027-01-01-01_20_30-跨年日记.txt', folder: '溟月的开发' },
                foldInk: 'receipt secret message should not render as card body',
            })];
            if (history) content.innerHTML = renderHostedAssistantSegments([{ tool_calls: calls }], s => marked.parse(s), doc);
            else content.append(...createHostedToolCallCard(doc, calls).children);

            const card = content.firstElementChild;
            assert.ok(card.matches('.maid-diary-bubble'), 'is native maid-diary-bubble');
            assert.equal(card.dataset.vcpBlockType, 'maid-diary');
            assert.equal(card.dataset.foldDiary, 'create');
            assert.equal(card.dataset.vcpToolCallId, 'c1');
            assert.equal(card.querySelector('.diary-title').textContent, '2027-01-01-01_20_30-跨年日记.txt');
            assert.equal(card.querySelector('.diary-date').textContent, '2027-01-01');
            assert.equal(card.querySelector('.diary-folder-name').textContent, '溟月的开发');
            assert.equal(card.querySelector('.diary-maid-name').textContent, '溟月');
            assert.equal(card.querySelector('.diary-content strong').textContent, '第一段');
            assert.match(card.querySelector('.diary-content').textContent, /Tag:折页, 新年/);
            assert.equal(card.querySelector('script, pre, .vcp-tool-details'), null);
            assert.equal(card.querySelector('.diary-fold-status')?.dataset.foldStatus, 'ok');
            assert.equal(card.querySelector('.diary-fold-status')?.textContent, '已保存');
            assert.doesNotMatch(card.textContent, /receipt secret message/);
        });

        test(`diary_update renders native A→B card in ${history ? 'history HTML' : 'live DOM'} (${theme})`, t => {
            const { doc, content } = makeDoc(t, { theme });
            const calls = [updateCall('u1', {
                maid: '溟月', folder: '日常', target: '旧 **目标**\r\n第二行', replace: '新目标\n替换后',
            }, {
                foldDiary: { fileName: '2026-12-31-23_00_00.txt', folder: '日常' },
            })];
            if (history) content.innerHTML = renderHostedAssistantSegments([{ tool_calls: calls }], s => marked.parse(s), doc);
            else content.append(...createHostedToolCallCard(doc, calls).children);

            const card = content.firstElementChild;
            assert.equal(card.dataset.vcpBlockType, 'maid-diary-update');
            assert.equal(card.dataset.foldDiary, 'update');
            assert.ok(card.classList.contains('maid-diary-update-bubble'));
            assert.equal(card.querySelector('.diary-update-title').textContent, 'DailyNote Update');
            assert.equal(card.querySelector('.diary-update-before .diary-update-content strong').textContent, '目标');
            assert.equal(linesOf(card.querySelector('.diary-update-after .diary-update-content')), '新目标\n替换后');
            assert.equal(linesOf(card.querySelector('.diary-update-before .diary-update-content')), '旧 目标\n第二行');
            assert.ok(card.querySelector('.diary-update-meta').textContent.includes('日常'));
            assert.ok(card.querySelector('.diary-update-meta').textContent.includes('2026-12-31-23_00_00.txt'));
            assert.equal(card.querySelector('.diary-fold-status')?.textContent, '已更新');
            assert.equal(card.querySelector('.diary-update-after pre, script'), null);
        });
    }
}

test('failed and cancelled diary writes carry honest badges and never fake success', t => {
    const { doc } = makeDoc(t);
    const calls = [
        createCall('f1', { maid: '溟月', Date: '2027-01-01', Content: '未落盘的正文' }, { foldStatus: 'failed' }),
        updateCall('u2', { folder: '日常', target: '找不到', replace: '替换' }, { foldStatus: 'failed' }),
        createCall('c2', { maid: '溟月', Date: '2027-01-01', Content: '被取消' }, { foldStatus: 'cancelled' }),
    ];
    const batch = createHostedToolCallCard(doc, calls);
    assert.deepEqual([...batch.children].map(n => n.querySelector('.diary-fold-status')?.dataset.foldStatus), ['failed', 'failed', 'cancelled']);
    assert.deepEqual([...batch.children].map(n => n.querySelector('.diary-fold-status')?.textContent), ['保存失败', '修改失败', '已取消']);
});

test('legacy empty diary projections {} fall back to tool bubbles instead of fake empty diary pages', t => {
    const { doc } = makeDoc(t);
    const calls = [
        { id: 'old1', type: 'function', function: { name: 'diary_create', arguments: '{}' }, foldStatus: 'ok' },
        { id: 'old2', type: 'function', function: { name: 'diary_update', arguments: '{}' }, foldStatus: 'ok' },
        { id: 'recall', type: 'function', function: { name: 'diary_recall', arguments: '{"query":"某事"}' }, foldStatus: 'ok' },
        { id: 'adv', type: 'function', function: { name: 'diary', arguments: '{"command":"list","folder":"日常"}' }, foldStatus: 'ok' },
    ];
    const batch = createHostedToolCallCard(doc, calls);
    assert.equal(batch.querySelectorAll('[data-fold-diary], .maid-diary-bubble, .maid-diary-update-bubble').length, 0);
    assert.equal(batch.querySelectorAll('.vcp-tool-use-bubble').length, 4);
    assert.match(batch.children[3].textContent, /日记 · 列出目录/);
});

test('legacy vcptools DailyNote entry still renders original card without fold badge', t => {
    const { doc } = makeDoc(t);
    const call = { id: 'v1', type: 'function', function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: 'DailyNote', command: 'create', maid: 'Nova', Date: '2026-12-01', Content: '原生旧入口' }) } };
    const card = createHostedToolCallCard(doc, [call]).firstElementChild;
    assert.ok(card.classList.contains('maid-diary-bubble'));
    assert.equal(card.dataset.foldDiary, undefined);
    assert.equal(card.querySelector('.diary-fold-status'), null);
});

test('diary cards are never swallowed by tool folding in any of the 5 presentation modes', t => {
    const { content } = makeDoc(t);
    const calls = [
        { id: 'f0', type: 'function', function: { name: 'forge_read_code', arguments: '{"path":"a.mjs"}' }, foldStatus: 'ok' },
        createCall('c1', { maid: '溟月', Date: '2027-01-01', Content: '信纸正文一' }),
        { id: 'f1', type: 'function', function: { name: 'forge_bash', arguments: '{"script":"echo hi"}' }, foldStatus: 'ok' },
        updateCall('u1', { folder: '日常', target: '甲', replace: '乙' }),
        { id: 'f2', type: 'function', function: { name: 'forge_bash', arguments: '{"script":"echo bye"}' }, foldStatus: 'ok' },
    ];
    content.innerHTML = renderHostedAssistantSegments([{ tool_calls: calls }], s => marked.parse(s), content.ownerDocument);
    const view = createToolPresentation({ root: content, getProfile: () => ({}) });
    t.after(() => view.dispose());
    for (const toolPresentation of ['legacy', 'compact', 'grouped', 'inline', 'process']) {
        view.apply(content, { toolPresentation, toolExpansion: 'none' });
        const cards = [...content.querySelectorAll('[data-fold-diary]')];
        assert.equal(cards.length, 2, `${toolPresentation}: two diary cards present`);
        assert.equal(cards[0].textContent.includes('信纸正文一'), true);
        for (const card of cards) {
            assert.equal(card.closest('.vcp-tool-process'), null, `${toolPresentation}: diary not inside tool-process group`);
            assert.equal(card.closest('[hidden]'), null, `${toolPresentation}: diary not hidden`);
        }
    }
});

test('liveFcCards renders streaming diary_create and diary_update drafts with routed fields', t => {
    const { doc } = makeDoc(t);
    const view = createLiveCalls(doc);
    doc.body.append(view.root);
    const send = (index, part) => view.append([{ parts: [{ index, ...part }] }]);

    const raw1 = JSON.stringify({ maid: '溟月', Date: '2027-01-01', Content: '**标题**\n正文行', Tag: '新 年 标签' });
    const cut1 = raw1.indexOf('正文行') + 3;
    send(0, { id: 'd1', name: 'diary_create', arguments: raw1.slice(0, cut1) });
    assert.ok(view.root.firstElementChild.classList.contains('maid-diary-bubble'));
    assert.match(view.root.firstElementChild.querySelector('.diary-content').textContent, /标题/);
    send(0, { arguments: raw1.slice(cut1) });
    const box1 = view.root.firstElementChild;
    assert.match(view.root.firstElementChild.querySelector('.diary-content').textContent, /Tag:新 年 标签/);

    const raw2 = JSON.stringify({ folder: '日常', target: '旧文本扩展', replace: '新文本', Content: '不应出现的混入字段' });
    const cut2 = raw2.indexOf('旧文本') + 3;
    send(1, { id: 'd2', name: 'diary_update', arguments: raw2.slice(0, cut2) });
    send(1, { arguments: raw2.slice(cut2) });
    const box2 = view.root.children[1];
    assert.ok(box2.classList.contains('maid-diary-update-bubble'));
    assert.equal(box2.querySelector('.diary-update-before .diary-update-content').textContent, '旧文本扩展');
    assert.equal(box2.querySelector('.diary-update-after .diary-update-content').textContent, '新文本');
});

test('process and inline modes keep surrounding tools folded while diary cards stay visible in place', t => {
    const { content } = makeDoc(t);
    const calls = [
        { id: 'f1', type: 'function', function: { name: 'forge_read_code', arguments: '{"path":"a.mjs"}' }, foldStatus: 'ok' },
        { id: 'f2', type: 'function', function: { name: 'forge_read_code', arguments: '{"path":"b.mjs"}' }, foldStatus: 'ok' },
        createCall('c1', { maid: '溟月', Date: '2027-01-01', Content: '中间信纸' }),
        { id: 'f3', type: 'function', function: { name: 'forge_read_code', arguments: '{"path":"c.mjs"}' }, foldStatus: 'ok' },
        { id: 'f4', type: 'function', function: { name: 'forge_read_code', arguments: '{"path":"d.mjs"}' }, foldStatus: 'ok' },
    ];
    content.innerHTML = renderHostedAssistantSegments([{ tool_calls: calls }], s => marked.parse(s), content.ownerDocument);
    content.closest('.message-item').classList.remove('streaming');
    const view = createToolPresentation({ root: content, getProfile: () => ({}) });
    t.after(() => view.dispose());

    view.apply(content, { toolPresentation: 'process', toolExpansion: 'none' });
    const groups = [...content.querySelectorAll('.vcp-tool-process')];
    assert.equal(groups.length, 2, 'tools before and after diary still fold into their own turn groups');
    const diary = content.querySelector('[data-fold-diary="create"]');
    assert.ok(diary, 'diary card still present after folding');
    assert.equal(diary.closest('.vcp-tool-process'), null);
    assert.equal(diary.closest('[hidden]'), null);
    assert.match(diary.textContent, /中间信纸/);

    for (const style of ['legacy', 'grouped', 'inline', 'process', 'legacy']) {
        view.apply(content, { toolPresentation: style, toolExpansion: 'none' });
        const cards = [...content.querySelectorAll('[data-fold-diary]')];
        assert.equal(cards.length, 1, `${style}: diary survives mode switches`);
        assert.equal(cards[0].closest('.vcp-tool-process'), null);
        assert.equal(cards[0].closest('[hidden]'), null);
    }
});

test('blank or malformed write arguments fall back to normal tool bubbles instead of empty diary pages', t => {
    const { doc } = makeDoc(t);
    const calls = [
        createCall('blank1', { maid: '溟月', Date: '2027-01-01', Content: '' }),
        createCall('blank2', { maid: '溟月', Date: '2027-01-01', Content: '   \n  ' }),
        updateCall('bad1', { target: '', replace: 'y' }),
        updateCall('bad2', { target: 'x', replace: null }),
        { id: 'raw', type: 'function', function: { name: 'diary_create', arguments: '{not json' }, foldStatus: 'failed' },
    ];
    const batch = createHostedToolCallCard(doc, calls);
    assert.equal(batch.querySelectorAll('[data-fold-diary], .maid-diary-bubble, .maid-diary-update-bubble').length, 0);
    assert.equal(batch.querySelectorAll('.vcp-tool-use-bubble').length, 5);
});

test('diary body, target, replace and Tag are HTML-sanitized without script, event handler or javascript: URLs', t => {
    const { doc } = makeDoc(t);
    const evil = '**正常** <script>window.pwn=1</script><img src=x onerror="window.pwn=2"> <a href="javascript:window.pwn=3">点我</a>';
    const calls = [
        createCall('x1', { maid: '溟月', Date: '2027-01-01', Content: evil, Tag: '<script>window.pwn=4</script>' }),
        updateCall('x2', { target: evil, replace: evil }),
    ];
    const history = doc.createElement('div');
    history.innerHTML = renderHostedAssistantSegments([{ tool_calls: calls }], s => marked.parse(s), doc);
    const live = doc.createElement('div');
    live.append(...createHostedToolCallCard(doc, calls).children);
    for (const root of [history, live]) {
        assert.equal(root.querySelector('script, img[onerror], [onclick]'), null);
        assert.equal(root.querySelector('a[href^="javascript:"]'), null);
        assert.match(root.textContent, /正常/);
    }
});

test('live draft commit replaces placeholder draft cleanly with finalized diary card and real receipt filename', t => {
    const { doc } = makeDoc(t);
    const view = createLiveCalls(doc);
    doc.body.append(view.root);
    const raw = JSON.stringify({ maid: '溟月', Date: '2027-01-01', fileName: '我填的后缀', Content: '流式正文', Tag: '流式' });
    view.append([{ parts: [{ index: 0, id: 'commit1', name: 'diary_create', arguments: raw }] }], false);
    assert.ok(view.root.firstElementChild.classList.contains('maid-diary-bubble'));

    const finished = createHostedToolCallCard(doc, [createCall('commit1', JSON.parse(raw), {
        foldDiary: { fileName: '2027-01-01-02_05_00-我填的后缀.txt', folder: '溟月' },
    })]);
    const segmentSlot = doc.createElement('div');
    doc.body.append(segmentSlot);
    segmentSlot.append(view.root);
    view.commit(finished, [{ id: 'commit1', function: { arguments: raw } }]);
    // Exact streamManager sequence after live.commit(...): mount batch children into the segment slot.
    segmentSlot.replaceWith(...finished.childNodes);
    assert.equal(doc.body.querySelectorAll('.maid-diary-bubble').length, 1);
    assert.equal(doc.body.querySelector('.diary-title').textContent, '2027-01-01-02_05_00-我填的后缀.txt');
    assert.equal(doc.body.querySelector('.diary-fold-status')?.textContent, '已保存');
    assert.equal(doc.body.querySelector('.diary-content').textContent.trim(), '流式正文\nTag:流式');
    assert.equal(view.root.isConnected, false);
});

test('real ledger -> toRows projection -> DOM shows confirmed filename, never leaks receipt body to replay', async t => {
    const { beginCard, endCard, validCards, replayProse } = await import('../modules/fold/runtime/tool-cards.mjs');
    const { toRows } = await import('../modules/fold/native/project-view.mjs');

    const turns = [{
        runId: 'rundiarye2e1', requestId: 'reqdiarye2e1', status: 'completed', user: '写篇新年日记', assistant: '写好了',
        userId: 'u-diary-e2e', timestamp: 1798800000000, cards: [],
    }];
    const run = { text: '写好了', cards: [] };
    const realCreateText = JSON.stringify({ message: '溟月 的日记已保存到 溟月 文件夹', folder: '溟月', fileName: '2027-01-01-02_10_30-元旦.txt', indexStatus: 'queued' }, null, 2);
    beginCard(run, { id: 'dce2e001', name: 'diary_create', desktop: true, arguments: { maid: '溟月', folder: '溟月', Date: '2027-01-01', fileName: '元旦', Content: '第一行\n第二行 **加粗**', Tag: '新年, 折页', ink: 'mark_history' } });
    endCard(run, 'dce2e001', 'ok', `diary_create success\n${realCreateText}`);

    beginCard(run, { id: 'ade2e001', name: 'diary', desktop: true, arguments: { command: 'create', maid: '溟月', Date: '2027-01-01', Content: '进阶新建正文' } });
    endCard(run, 'ade2e001', 'ok', `diary_create success\n${JSON.stringify({ folder: '溟月', fileName: '2027-01-01-02_10_31-进阶.txt' })}`);

    beginCard(run, { id: 'due2e001', name: 'diary_update', desktop: true, arguments: { folder: '溟月', target: '第一行', replace: '替换第一行' } });
    endCard(run, 'due2e001', 'failed', 'diary_update error\nTarget content not found');

    assert.equal(validCards(run.cards), true);
    turns[0].cards = run.cards;
    const identity = t => ({ id: t.userId || `${t.runId}-a`, timestamp: t.timestamp || 1798800000001 });
    const binding = { topicId: 'topic-diary-e2e', ownerId: '溟月' };
    const rows = toRows(turns, identity, binding, true);
    const assistantRow = rows.find(r => r.role === 'assistant');
    assert.ok(Array.isArray(assistantRow.assistantSegments));

    const { content, doc } = makeDoc(t);
    content.innerHTML = renderHostedAssistantSegments(assistantRow.assistantSegments, s => marked.parse(s), doc);
    const cards = [...content.querySelectorAll('[data-fold-diary]')];
    assert.equal(cards.length, 3);
    assert.equal(cards[0].querySelector('.diary-title').textContent, '2027-01-01-02_10_30-元旦.txt');
    assert.equal(cards[0].querySelector('.diary-folder-name').textContent, '溟月');
    assert.equal(cards[0].querySelector('.diary-fold-status').textContent, '已保存');
    assert.equal(cards[1].querySelector('.diary-title').textContent, '2027-01-01-02_10_31-进阶.txt');
    assert.equal(cards[2].querySelector('.diary-fold-status').textContent, '修改失败');
    assert.equal(cards[2].dataset.foldDiary, 'update');

    // Cross-turn model replay never carries the diary prose or receipt content.
    const replayed = replayProse({ status: 'completed', assistant: '写好了', cards: run.cards });
    assert.equal(replayed.cards, undefined);
    assert.doesNotMatch(JSON.stringify(replayed), /第一行|进阶新建正文|替换第一行/);
});

test('live DOM and history HTML for mixed diary + tool batch are identical', t => {
    const { doc } = makeDoc(t);
    const calls = [
        createCall('c1', { maid: '溟月', Date: '2027-01-01', Content: '甲 **粗体**' }),
        { id: 'f1', type: 'function', function: { name: 'forge_read_code', arguments: '{"path":"a.mjs"}' }, foldStatus: 'ok' },
        updateCall('u1', { target: '旧', replace: '新' }, { foldStatus: 'failed' }),
    ];
    const live = createHostedToolCallCard(doc, calls);
    const history = doc.createElement('div');
    history.innerHTML = renderHostedAssistantSegments([{ tool_calls: calls }], s => marked.parse(s), doc);
    assert.deepEqual([...live.children].map(n => n.outerHTML), [...history.children].map(n => n.outerHTML));
});
