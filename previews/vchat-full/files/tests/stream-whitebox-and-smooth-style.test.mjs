import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { Marked } from 'marked';
import { isBareContainerShell, isIncompleteLeadingHtmlTag, computeSmoothHiddenMarkupEnd } from '../modules/renderer/streamIslandGate.js';
import { tokenizeVcpDocument } from '../modules/renderer/vcpDocumentScanner.js';

const moduleUrl = new URL('../modules/renderer/streamManager.js', import.meta.url);
let source = fs.readFileSync(moduleUrl, 'utf8');
source = source.replace(/from\s+(['"])(\.[^'"]+)\1/g,
    (_, quote, relative) => `from ${quote}${new URL(relative, moduleUrl).href}${quote}`);
source = source.replace(/    attachStreamProjection,\r?\n/,
    '    probeFrame: renderStreamFrame,\n    probeSmooth: processAndRenderSmoothChunk,\n    probeState: getOrCreateStreamSegmentState,\n    attachStreamProjection,\n');
const { createStreamProjection } = await import(
    'data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

test('isBareContainerShell identifies empty styled #vcp-root shells while releasing real content and visuals', () => {
    assert.equal(
        isBareContainerShell('<div id="vcp-root" class="nova-audit" style="width:100%;background:#FAF8F4;padding:28px 32px;">'),
        true,
    );
    assert.equal(
        isBareContainerShell('<div id="vcp-root" style="background:#fff">\n<style>.a{color:#000}</style>\n<div class="wrap"><div class="head">'),
        true,
    );
    assert.equal(
        isBareContainerShell('<div id="vcp-root" style="background:#fff"><!-- VCP-SCOPED-STYLE-EXTRACTED --><h2>标题'),
        false,
    );
    assert.equal(
        isBareContainerShell('<div class="bh-root"><div class="bh-ring"></div>'),
        false,
    );
    assert.equal(
        isBareContainerShell('<div class="card"><svg viewBox="0 0 10 10">'),
        false,
    );
    assert.equal(
        isBareContainerShell('```html\n<div id="vcp-root">\n'),
        false,
    );
});

test('computeSmoothHiddenMarkupEnd skips <div ...><style>...</style> in one jump without touching code fences or prose', () => {
    const bigCss = '.nova-card { background: #fff; padding: 28px; }\n'.repeat(80);
    const htmlDoc = `<div id="vcp-root" style="background:#FAF8F4;padding:28px;">\n<style>${bigCss}</style>\n<div class="wrap"><h2>放心吧主人！</h2></div></div>`;
    const holder = {};
    const jumped = computeSmoothHiddenMarkupEnd(htmlDoc, 0, holder);
    assert.equal(htmlDoc.slice(jumped, jumped + 6), '放心吧主人！');

    assert.equal(computeSmoothHiddenMarkupEnd(htmlDoc, jumped, holder), jumped);

    const fenced = '```html\n<div id="vcp-root">\n<style>.x { color: red; }</style>\n</div>\n```';
    for (let pos = 0; pos < fenced.length; pos += 5) {
        assert.equal(computeSmoothHiddenMarkupEnd(fenced, pos, {}), pos);
    }

    const inline = '请检查 `<style>.x{}</style>` 的写法';
    const backtickIdx = inline.indexOf('`');
    assert.equal(computeSmoothHiddenMarkupEnd(inline, backtickIdx, {}), backtickIdx);
});

test('hidden markers in display/protocol domains never fast-forward', () => {
    const code = '<style>a{color:red}</style><script>text</script>';
    for (const text of ['<think>\n'+code+'\n</think>\n', '<code>'+code+'</code>', '<pre>'+code+'</pre>',
        '`'+code+'`', '```html\n'+code+'\n```', '<<<['+'TOOL_REQUEST]>>>'+code+'<<<[END_TOOL_REQUEST]>>>',
        '[[VCP调用结果信息汇总:'+code+'VCP调用结果结束]]']) {
        const holder = {};
        for (let i = text.indexOf(code); i < text.indexOf(code) + code.length; i++) {
            assert.equal(computeSmoothHiddenMarkupEnd(text, i, holder), i, text);
        }
    }
    assert.equal(computeSmoothHiddenMarkupEnd('<div>'+'x'.repeat(256 * 1024), 0), 0);
});

test('prose retains its ordinary one-character budget', async t => {
    const f = await createWhiteboxFixture(t);
    try {
        f.append('海上日出');
        f.stepSmooth();
        assert.equal(f.state().visibleTextLength, 1);
        assert.equal(f.state().queuedChars, 3);
    } finally { await f.dispose(); }
});

test('direct projection also suppresses the shell and exposes the first heading without cooldown', async t => {
    const f = await createWhiteboxFixture(t, { smooth: false });
    try {
        f.append('<div id="vcp-root" style="padding:20px"><style>.x{color:red}</style>');
        f.projection.probeFrame(f.message.id);
        assert.equal(f.root.querySelector('#vcp-root'), null);
        assert.ok(f.root.querySelector('.thinking-indicator'));
        assert.equal(f.publishedCss.at(-1)?.length, 1);
        f.setNow(1010);
        f.append('<h2>灯塔');
        f.projection.probeFrame(f.message.id);
        assert.equal(f.root.querySelector('#vcp-root h2')?.textContent, '灯塔');
    } finally { await f.dispose(); }
});

async function createWhiteboxFixture(t, { smooth = true, isThinking = true } = {}) {
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', {
        url: 'https://vcpchat.local/', pretendToBeVisual: true,
    });
    const root = dom.window.document.getElementById('chat');
    const marked = new Marked();
    let now = 1000;
    let timerId = 0;
    const timers = new Map();
    t.mock.method(Date, 'now', () => now);
    dom.window.requestAnimationFrame = () => 1;
    dom.window.cancelAnimationFrame = () => {};
    dom.window.setTimeout = (cb, delay) => {
        timers.set(++timerId, { cb, due: now + delay });
        return timerId;
    };
    dom.window.clearTimeout = id => timers.delete(id);

    const publishedCss = [];
    const projection = createStreamProjection();
    projection.attachStreamProjection({
        window: dom.window,
        document: dom.window.document,
        chatMessagesDiv: root,
        currentSelectedItemRef: { get: () => ({ id: 'nova' }) },
        currentTopicIdRef: { get: () => 'topic-1' },
        globalSettingsRef: { get: () => ({ enableSmoothStreaming: smooth, minChunkBufferSize: 1 }) },
        viewAuthority: { isCurrent: () => true },
        transientStreamHistory: {
            async prepare() {},
            async finalize({ messageId, content }) {
                return { message: { id: messageId, role: 'assistant', content }, history: [] };
            },
            discard() {},
            dispose() {},
        },
        electronAPI: { onDesktopStatus: () => () => {} },
        uiHelper: { scrollToBottom() {}, captureChatScrollFollow: () => ({ followBottom: false, generation: 0 }) },
        renderMessage(message) {
            const item = dom.window.document.createElement('article');
            item.id = 'vcp-bubble-test';
            item.className = 'message-item' + (message.isThinking ? ' thinking' : '');
            item.dataset.messageId = message.id;
            item.innerHTML = message.isThinking
                ? '<div class="md-content"><span class="thinking-indicator">思考中<span class="thinking-indicator-dots">...</span></span></div>'
                : '<div class="md-content"></div>';
            root.append(item);
            return item;
        },
        processAssistantScopedHtmlContent(text, scopeId, _item, options) {
            return tokenizeVcpDocument(text, { mode: options.mode || 'final' }).map(region => {
                const raw = text.slice(region.start, region.end);
                if (region.kind !== 'style' || !region.closed) return raw;
                options?.cssChunks?.push(`${scopeId}:${raw}`);
                return '<!-- VCP-SCOPED-STYLE-EXTRACTED -->';
            }).join('');
        },
        updateStreamScopedCss(chunks) {
            publishedCss.push([...chunks]);
        },
        parseTail: text => marked.parse(text),
        parseFull: text => marked.parse(text),
        async renderPostProcessedHtml(el, html) { el.innerHTML = html; },
    });

    const message = {
        id: 'msg-1', role: 'assistant', content: '', isThinking,
        agentId: 'nova', topicId: 'topic-1', streamOperationId: 'op-1',
    };
    await projection.startStreamingMessage(message);
    return {
        dom, root, projection, message, publishedCss,
        setNow(next) { now = next; },
        append(text) { projection.appendStreamChunk(message.id, { content: text }, message, 'op-1'); },
        appendHostedCall() {
            projection.appendStreamChunk(message.id, {
                vcpHostedToolCalls: [{ id: 'c1', type: 'function', function: { name: 'PowerShellExecutor', arguments: '{}' } }],
            }, message, 'op-1');
        },
        stepSmooth() { projection.probeSmooth(message.id); },
        state() { return projection.probeState(message.id); },
        async dispose() { await projection.dispose(); dom.window.close(); },
    };
}

test('post-tool #vcp-root stream suppresses empty white box and fast-forwards 3.5KB <style> in 1 frame', async t => {
    const f = await createWhiteboxFixture(t, { smooth: true, isThinking: true });
    try {
        f.appendHostedCall();
        f.stepSmooth();

        const openRoot = '<div id="vcp-root" class="nova-audit" style="width:100%;background:#FAF8F4;padding:28px 32px;">\n';
        const hugeCss = '<style>\n' + '.nova-audit .card { background:#fff; padding:16px; border:1px solid #ddd; }\n'.repeat(48) + '</style>\n';
        assert.ok(hugeCss.length > 3400);

        f.append(openRoot + hugeCss.slice(0, 400));
        f.stepSmooth();
        assert.equal(f.root.querySelector('#vcp-root'), null, 'must NOT mount an empty white #vcp-root box while <style> is streaming');

        for (let i = 400; i < hugeCss.length; i += 40) {
            f.setNow(1000 + i);
            f.append(hugeCss.slice(i, i + 40));
            f.stepSmooth();
            assert.equal(f.root.querySelector('#vcp-root'), null, 'empty shell stays suppressed even when </style> closes before prose');
        }
        assert.equal(f.publishedCss.at(-1)?.length, 1, 'closed <style> is pre-warmed into scoped CSS immediately');

        f.setNow(5015);
        f.append('<div class="wrap"><h2>放心吧，潮汐数据已更新。现在检查最新的航线和海面风速。</h2><p>后续正文继续丝滑输出。</p></div></div>');
        f.stepSmooth();

        const mountedRoot = f.root.querySelector('#vcp-root');
        assert.ok(mountedRoot, '#vcp-root mounts immediately once visible prose arrives');
        assert.match(mountedRoot.textContent, /放心吧/, 'first smooth frame after </style> already renders heading text instead of stalling in CSS');
    } finally {
        await f.dispose();
    }
});

test('single-turn thinking indicator stays intact during empty shell + <style> and swaps atomically on first visible text', async t => {
    const f = await createWhiteboxFixture(t, { smooth: true, isThinking: true });
    try {
        const openAndPartialStyle = '<div id="vcp-root" style="background:#FAF8F4;padding:28px;">\n<style>.x { color: #111; ';
        f.append(openAndPartialStyle);
        f.stepSmooth();
        assert.ok(f.root.querySelector('.thinking-indicator'), 'thinking indicator must stay visible while waiting for <style> to close');
        assert.equal(f.root.querySelector('#vcp-root'), null, 'no empty white box before visible content');

        f.setNow(1200);
        f.append('}</style>\n<h2>首屏秒出</h2></div>');
        f.stepSmooth();
        assert.equal(f.root.querySelector('.thinking-indicator'), null, 'thinking indicator is removed once visible prose mounts');
        assert.ok(f.root.querySelector('#vcp-root'));
        assert.match(f.root.querySelector('#vcp-root').textContent, /首屏/);
    } finally {
        await f.dispose();
    }
});

test('post-tool <think>...</think> followed by #vcp-root + 3.5KB <style> renders thought chain without white box below it', async t => {
    const f = await createWhiteboxFixture(t, { smooth: true, isThinking: true });
    try {
        f.appendHostedCall();
        f.stepSmooth();

        const thinkBlock = '<think>\n先核对双端 git diff 与缓存账单。\n</think>\n';
        f.append(thinkBlock);
        for (let i = 0; f.state().queuedChars > 0 && i < 100; i++) f.stepSmooth();
        assert.equal(f.state().queuedChars, 0);
        assert.ok(f.state().stableCutoff >= thinkBlock.trimEnd().length, 'closed <think> block is promoted into stable blocks');

        const openRoot = '<div id="vcp-root" class="nova-audit" style="width:100%;background:#FAF8F4;padding:28px 32px;">\n';
        const hugeCss = '<style>\n' + '.nova-audit .row { display:flex; gap:12px; background:#fff; }\n'.repeat(55) + '</style>\n';
        f.append(openRoot + hugeCss.slice(0, 500));
        f.stepSmooth();
        assert.equal(f.root.querySelector('#vcp-root'), null, 'no empty white #vcp-root box below thought chain while <style> streams');

        f.setNow(3000);
        f.append(hugeCss.slice(500));
        f.stepSmooth();
        assert.equal(f.root.querySelector('#vcp-root'), null, 'still no empty white #vcp-root box when </style> closes before heading');

        // 10ms later, heading arrives inside cooldown window -> immediate atomic mount!
        f.setNow(3010);
        f.append('<h2>真相水落石出</h2></div>');
        f.stepSmooth();
        const mounted = f.root.querySelector('#vcp-root');
        assert.ok(mounted, '#vcp-root mounts immediately once heading text arrives');
        assert.match(mounted.textContent, /真相/);
    } finally {
        await f.dispose();
    }
});

test('split raw blocks prewarm CSS without mounting a padded shell; first visible frame remains paced', async t => {
    const f = await createWhiteboxFixture(t);
    try {
        const head = '<div id="vcp-root" style="background:white;padding:30px">';
        f.append(head);
        for (let i = 0; i < 90 && f.state().queuedChars; i++) f.stepSmooth();
        assert.equal(f.root.querySelector('#vcp-root'), null);
        assert.ok(f.root.querySelector('.thinking-indicator'));
        f.setNow(1700);
        f.append('<style>.x{color:red}</style><script>/*');
        for (let i = 0; i < 10; i++) f.append('x'.repeat(370));
        f.append('*/</scr');
        f.stepSmooth();
        assert.equal(f.root.querySelector('#vcp-root'), null);
        assert.equal(f.publishedCss.at(-1)?.length, 1);
        f.setNow(1710);
        f.append('ipt>');
        f.stepSmooth();
        assert.equal(f.root.querySelector('#vcp-root'), null);
        f.setNow(1720);
        const prose = '🌊海岸'.repeat(70);
        f.append('<span>' + prose);
        f.stepSmooth();
        const text = f.root.querySelector('#vcp-root span')?.textContent;
        assert.ok(text?.startsWith('🌊海') && text.length < prose.length);
        assert.ok(!/[\uD800-\uDBFF]$/.test(text));
    } finally { await f.dispose(); }
});

test('long script followed by heading in queued network fragments does not spend frames on raw code', async t => {
    const f = await createWhiteboxFixture(t);
    try {
        const source = '<div id="vcp-root"><script>/*' + 'm'.repeat(3400) + '*/</script><h2>晨光' + '正文'.repeat(42);
        for (let i = 0; i < source.length; i += 480) f.append(source.slice(i, i + 480));
        f.stepSmooth();
        assert.match(f.root.querySelector('h2')?.textContent || '', /^晨光/);
    } finally { await f.dispose(); }
});

test('split opening <div id="vcp-root"> tag + 5KB <style> never flashes an empty bubble and updates canvas progress live', async t => {
    assert.equal(isIncompleteLeadingHtmlTag('<'), true);
    assert.equal(isIncompleteLeadingHtmlTag('<d'), true);
    assert.equal(isIncompleteLeadingHtmlTag('<div id="vcp-root" class="calder'), true);
    assert.equal(isIncompleteLeadingHtmlTag('<div id="vcp-root">'), false);

    const f = await createWhiteboxFixture(t, { smooth: true, isThinking: true });
    try {
        // Simulate real Gemini SSE chunking where opening tag arrives in tiny fragments
        for (const frag of ['<', 'di', 'v id="vcp-', 'root" class="calder-04" style="width:100%">\n', '<sty', 'le>\n']) {
            f.append(frag);
            f.stepSmooth();
            const ind = f.root.querySelector('.thinking-indicator');
            assert.ok(ind, `thinking indicator must NOT vanish into empty box on fragment: ${JSON.stringify(frag)}`);
            assert.ok(f.root.querySelector('.md-content').textContent.trim().length > 0, 'bubble must never be empty');
        }

        // Stream 5KB of CSS rules across chunks and verify live KB stage label ticks up
        for (let i = 0; i < 25; i++) {
            f.setNow(1100 + i * 30);
            f.append('.calder-04 .arm-' + i + ' { transform: rotate(' + i + 'deg); color: #111; background: #f4f1e8; }\n'.repeat(3));
            f.stepSmooth();
            const ind = f.root.querySelector('.thinking-indicator');
            assert.ok(ind, 'thinking indicator stays visible throughout 5KB <style> generation');
            assert.match(ind.textContent, /正在编织视觉画布/, 'shows live canvas building stage');
        }

        // Close </style> and stream first visible title -> 0ms atomic swap!
        f.setNow(2200);
        f.append('</style>\n<div class="cm-poster"><h2>秩序/怪念 配重平衡仪</h2></div></div>');
        f.stepSmooth();
        assert.equal(f.root.querySelector('.thinking-indicator'), null);
        assert.match(f.root.querySelector('#vcp-root h2')?.textContent || '', /^秩序/);
        for (let i = 0; f.state().queuedChars > 0 && i < 30; i++) f.stepSmooth();
        assert.match(f.root.querySelector('#vcp-root h2')?.textContent || '', /配重平衡仪/);
    } finally {
        await f.dispose();
    }
});

for (const hosted of [false,true]) test(`bubble summary survives stream root creation: hosted=${hosted}`, async t => {
    const {syncThoughtPanels}=await import('../modules/renderer/toolPresentation.js');
    const f=await createWhiteboxFixture(t);
    try {
        const body=f.root.querySelector('.md-content'), doc=body.ownerDocument;
        const panel=doc.createElement('details');panel.className='fold-thought';panel.open=true;
        panel.innerHTML='<summary>Summary</summary>Public';
        syncThoughtPanels(body,new Map([[undefined,panel]]));panel.firstChild.focus();
        if(hosted) f.appendHostedCall(); else f.append('海上日出');
        f.stepSmooth();
        assert(body.firstChild===panel && panel.open && panel.firstChild===doc.activeElement);
        assert(body.querySelector(hosted?'[data-vcp-tool-call-id]':'.vcp-stream-tail-root'));
        assert.equal(body.querySelector('.thinking-indicator'),null);
    } finally { await f.dispose(); }
});
