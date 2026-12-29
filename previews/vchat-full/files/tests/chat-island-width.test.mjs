import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const source = readFileSync(new URL('../styles/messageRenderer.css', import.meta.url), 'utf8');
const { document } = new JSDOM('<main class="main-content"><div class="chat-messages-container"><div id="chatMessages"></div></div></main>').window;
// Check the real selectors and declarations, not simulated layout metrics.
const style = document.createElement('style');
style.textContent = source;
document.head.append(style);
const rules = Array.from(style.sheet.cssRules).filter(rule => rule.selectorText);
const declaration = (node, key, value) => rules.find(rule =>
    rule.style.getPropertyValue(key) === value && node.matches(rule.selectorText));

function message(role, markup) {
    const row = document.createElement('div');
    row.className = 'message-item ' + role;
    row.innerHTML = `<div class="details-and-bubble-wrapper"><div class="md-content">${markup}</div></div>`;
    return row.querySelector('.md-content');
}
const root = '<div id="vcp-root" style="max-width:320px;margin-left:45px">A</div>';
for (const [name, markup] of Object.entries({
    tail: `<div class="vcp-stream-tail-root">${root}</div>`,
    tool: `<div class="vcp-hosted-tool-call"></div><div><div class="vcp-stream-tail-root">${root}</div></div>`,
    stable: `<div class="vcp-stream-stable-root"><div class="vcp-stream-stable-blocks-root">${root}</div></div>`,
    history: root,
})) {
    test(`assistant island fills the existing layout cap: ${name}`, () => {
        const md = message('assistant', markup);
        const outer = declaration(md, 'width', '100%');
        assert.ok(outer);
        assert.equal(outer.style.getPropertyValue('max-width'), '');
        assert.equal(outer.style.getPropertyValue('box-sizing'), 'border-box');
        const inner = declaration(md.querySelector('#vcp-root'), 'max-width', '100%');
        assert.ok(inner);
        // jsdom can lose !important on max-width and box-sizing during CSSOM serialization.
        const start = source.indexOf(inner.selectorText);
        assert.notEqual(start, -1);
        const block = source.slice(start, source.indexOf('}', start));
        for (const [key, value] of Object.entries({
            width: '100%', 'max-width': '100%', 'margin-left': '0', 'margin-right': '0', 'box-sizing': 'border-box',
        })) {
            assert.match(block, new RegExp(`(?:^|[;{])\\s*${key}:\\s*${value}\\s*!important\\s*;`));
        }
        md.textContent = 'ok';
        assert.ok(!md.matches(outer.selectorText));
    });
}

test('short prose, code examples, user and system messages keep their own widths', () => {
    for (const md of [message('assistant', 'ok'), message('assistant', '<pre>&lt;div id="vcp-root"&gt;</pre>'),
        message('user', root), message('system', root)]) {
        assert.ok(!declaration(md, 'width', '100%'));
    }
});

test('main scrollport reserves the scrollbar before the first long response', () => {
    assert.ok(declaration(document.querySelector('.chat-messages-container'), 'scrollbar-gutter', 'stable'));
});
