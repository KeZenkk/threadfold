import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import morphdom from 'morphdom';
import {
    createVcpRootIncrementalState,
    renderVcpRootIncrementalFrame,
    tryAdoptVcpRootTerminalInPlace,
} from '../modules/renderer/vcpRootIncrementalStream.js';

function createDomHarness() {
    const dom = new JSDOM('<!DOCTYPE html><html><body><div class="message-item" id="m-1"><div class="md-content"><div data-vcp-stream-zone="tail"></div></div></div></body></html>');
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.Node = dom.window.Node;
    return {
        dom,
        doc: dom.window.document,
        messageItem: dom.window.document.getElementById('m-1'),
        contentDiv: dom.window.document.querySelector('.md-content'),
        tailRoot: dom.window.document.querySelector('[data-vcp-stream-zone="tail"]'),
    };
}

test('vcpRootIncrementalStream locks closed child blocks once, compiles style once, and adopts DOM in place at terminal', () => {
    const { contentDiv, tailRoot, messageItem } = createDomHarness();
    const state = createVcpRootIncrementalState();
    const epoch = {};
    const publishedCss = [];
    const helpers = {
        scopeId: 'm-1',
        messageItem,
        morphdom,
        prepareFragmentHtml: s => s,
        processImages: () => {},
        extractScopedCss: (raw, _sId, _item, out) => out.push(raw),
        publishScopedCss: chunks => publishedCss.push([...chunks]),
    };

    const card = [
        '<div id="vcp-root" class="syn-demo" style="width:100%;margin:0;box-sizing:border-box;">',
        '<style>.syn-demo .box { color: #38bdf8; }</style>',
        '<svg viewBox="0 0 100 20"><path d="M0 10 L100 10" stroke="#38bdf8"/></svg>',
        '<div class="box box-a"><h4>模块 A</h4><p>第一段稳定闭合内容</p></div>',
        '<div class="box box-b"><h4>模块 B</h4><p>第二段逐字流式生长内容</p></div>',
        '<script>window.__demoLoaded = true;</script>',
        '</div>'
    ].join('');

    let lockedBoxARef = null;
    for (let pos = 18; pos <= card.length; pos += 19) {
        const slice = card.slice(0, pos);
        state.advance(slice, epoch);
        assert.equal(state.fallback, false);
        renderVcpRootIncrementalFrame(state, slice, tailRoot, helpers);
        const currentBoxA = tailRoot.querySelector('.box-a');
        if (currentBoxA && slice.includes('</div><div class="box box-b">')) {
            if (!lockedBoxARef) lockedBoxARef = currentBoxA;
            else assert.equal(currentBoxA, lockedBoxARef, 'locked child DOM node must never be recreated during subsequent frames');
        }
    }

    state.advance(card, epoch);
    renderVcpRootIncrementalFrame(state, card, tailRoot, helpers);
    assert.equal(state.stats.styleBlocksCompiled, 1, '<style> block should be compiled exactly once');
    assert.ok(lockedBoxARef, 'box-a should have been locked during streaming');

    const adopted = tryAdoptVcpRootTerminalInPlace(state, card, contentDiv, messageItem, helpers);
    assert.equal(adopted, true, 'terminal should adopt #vcp-root in place');
    assert.equal(contentDiv.children.length, 1);
    assert.equal(contentDiv.firstElementChild.id, 'vcp-root');
    assert.equal(contentDiv.querySelector('.box-a'), lockedBoxARef, 'terminal adoption must preserve exact DOM identity of locked children');
    assert.equal(contentDiv.querySelectorAll('script').length, 1, 'inert script tag preserved for terminal animation runner');
});

test('vcpRootIncrementalStream safety lock falls back immediately on mismatched/broken HTML tags or VCP protocols', () => {
    const broken = '<div id="vcp-root" class="broken"><div class="inner"><span>漏掉闭合直接关外层</div></div>';
    const s1 = createVcpRootIncrementalState();
    s1.advance(broken, {});
    assert.equal(s1.fallback, true);
    assert.match(s1.fallbackReason, /^mismatched-closing-tag:/);

    const withProtocol = '<div id="vcp-root" class="tool"><<<[TOOL_REQUEST]>>></div>';
    const s2 = createVcpRootIncrementalState();
    s2.advance(withProtocol, {});
    assert.equal(s2.fallback, true);
    assert.equal(s2.fallbackReason, 'protocol-or-markdown-fence');

    const nonVcpRoot = '<div class="ordinary-div"><p>hello</p></div>';
    const s3 = createVcpRootIncrementalState();
    s3.advance(nonVcpRoot, {});
    assert.equal(s3.eligible, false);
});
