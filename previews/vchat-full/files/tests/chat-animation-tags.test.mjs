import test from 'node:test';
import assert from 'node:assert/strict';
import { collectStrictAnimationIslands as collect } from '../modules/renderer/strictAnimationIsland.js';

const chat = source => collect(source, { chatReadouts: true });
const wrap = body => `<div class="sensor">${body}<script>void 0</script></div>`;
const svg = body => `<svg><defs>${body}</defs></svg>`;
const samples = {
    output: '<output class="n">12</output>',
    meter: '<meter min="0" max="10" value="5">5</meter>',
    progress: '<progress value=".5" max="1">50%</progress>',
    clipPath: svg('<clipPath id="rim"><circle r="9"/></clipPath>'),
    mask: svg('<mask id="glow"><rect width="1" height="1"/></mask>'),
    pattern: svg('<pattern id="p"><path d="M0 1"/></pattern>'),
};
for (const [key, sample] of Object.entries(samples)) {
    test(`chat animation ${key}: complete island only; document host unchanged`, () => {
        const source = wrap(sample);
        assert.deepEqual(collect(source, { includeStyleOnly: true }), []);
        for (let i = 0; i < source.length; i++) {
            assert.deepEqual(chat(source.slice(0, i)), [], `premature at ${i}`);
        }
        assert.deepEqual(chat(source), [{ start: 0, end: source.length, hasScript: true }]);
    });
}

test('mixed case, source offsets and normal flow remain stable', () => {
    const a = wrap('<span>1</span>');
    const b = wrap('<OUTPUT title="a > b">A</OUTPUT>' + Object.values(samples).join(''));
    const src = a + '\n' + b;
    assert.deepEqual(chat(src).map(r => src.slice(r.start, r.end)), [a, b]);
});

test('no namespace crossover, ambiguous structure, implicit closing or handler promotion', () => {
    for (const body of [
        ...['output', 'meter', 'progress'].flatMap(t => [`<${t}/>`, `<${t}>`, svg(`<${t}></${t}>`)]),
        ...['clipPath', 'mask', 'pattern'].flatMap(t => [`<${t}></${t}>`, svg(`<${t}/>`)]),
        '<output onclick="x()">0</output>', '<meter><progress></meter></progress>',
        '<output></output extra>', '<form><output></output></form>', '<output form="outside">1</output>',
        '<output><script>void 0</script></output>', '<progress><progress></progress></progress>',
        '<output><input></output>', '<output><button>go</button></output>',
        svg('<mask><div></div></mask>'), svg('<mask><script>void 0</script></mask>'),
        svg('<foreignObject><output></output></foreignObject>'), svg('<animate/>'),
        '<h1>heading</h1>', '<table><tr><td>1</td></tr></table>',
    ]) assert.deepEqual(chat(wrap(body)), [], body);
});

for (const body of [
    '<output/form=x>1</output>', '<output id="n"form="outside">1</output>',
    '<svg><div><g><mask></mask></g></div></svg>',
    '<svg><span></span><mask></mask></svg>',
    svg('<clipPath><stop/></clipPath>'),
]) test(`chat extensions reject parser recovery: ${body}`, () => {
    assert.deepEqual(chat(wrap(body)), []);
});

test('protected regions, ambiguous parents and budget limits stay closed', () => {
    const a = wrap(samples.output + samples.mask);
    for (const source of [
        '```html\n' + a + '\n```', '`' + a + '`', '<think>\n' + a + '\n</think>',
        '[[VCP调用结果信息汇总:\n' + a + '\nVCP调用结果结束]]',
        '<<<[TOOL_REQUEST]>>>\n' + a + '\n<<<[END_TOOL_REQUEST]>>>',
        '<div><meter>\n' + a + '\n</div>', '<!--\n' + a,
        wrap('x'.repeat(256 * 1024) + samples.output),
        wrap('<div>'.repeat(127) + samples.output + '</div>'.repeat(127)),
    ]) assert.deepEqual(chat(source), []);
});
