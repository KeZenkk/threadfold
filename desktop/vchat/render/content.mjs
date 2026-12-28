// 改编自 lioensky/VCPChat @ 0f2b17ca3f55477ca3a1b3a6a3edcd3c44e66d29
// modules/renderer/{renderTemplateCompiler,mathRenderer}.js
// CC BY-NC-SA 4.0 https://creativecommons.org/licenses/by-nc-sa/4.0/
import { applyMarkdownPolicy } from './vendor/markdownPolicy.mjs';
import { svgDrawing } from './svg.mjs';
import { htmlBlock } from './inline-html.mjs';
import { styleCard, copyControl } from './card.mjs';

const HTML = 'http://www.w3.org/1999/xhtml';
const STATIC_TAGS = new Set([
    'article', 'section', 'header', 'footer', 'figure', 'figcaption', 'main', 'aside',
    'p', 'br', 'hr', 'div', 'span', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'em', 'b', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sup', 'sub', 'kbd', 'samp', 'var',
    'ol', 'ul', 'li', 'dl', 'dt', 'dd', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
]);
const EMOJI = new Map([
    [':smile:', '😄'], [':grin:', '😁'], [':joy:', '😂'], [':heart:', '❤️'],
    [':thumbsup:', '👍'], [':+1:', '👍'], [':wave:', '👋'], [':tada:', '🎉'],
]);


// 上游的分隔符、转义和花括号规则；单美元仅匹配紧贴正文的同一行，不跨代码域。
// Marked 在同一行内 token 列表上逐步消费前缀；重建阶段则逐个文本节点扫描。
// 从尾部计位，只记到文末仍未闭合的左括号，不缓存正文或跨段复用。
const unclosed = new WeakMap();
function expressionAt(text, start, owner) {
    const left = text.slice(start, start + 2);
    const single = left[0] === '$' && left !== '$$';
    if (!single && left !== '$$' && left !== '\\(' && left !== '\\[') return;
    if (single && /[\s{]/.test(left[1])) return;
    const right = single ? '$' : left === '$$' ? '$$' : left === '\\(' ? '\\)' : '\\]';
    const body = start + right.length;
    let braces;
    for (let i = body; i < text.length; i++) {
        const char = text[i];
        if (char === '`' || (single && char === '\n')) return;
        if (char === '<' && /^<\/?(?:code|pre)\b/i.test(text.slice(i, i + 8))) return;
        if (!braces?.length && text.startsWith(right, i)) {
            // 价格区间 $5-$10 不是公式；$a$$b$ 则允许两段行内公式紧邻。
            if (single && (/\s/.test(text[i - 1]) || /\d/.test(text[i + 1]))) return;
            const source = text.slice(body, i);
            if (!source.trim()) return;
            return { source, end: i + right.length, displayMode: left === '$$' || left === '\\[' };
        }
        if (char === '\\') i++;
        else if (char === '{') {
            const offset = text.length - i;
            if (unclosed.get(owner)?.has(offset)) return;
            (braces ??= []).push(offset);
        } else if (char === '}') braces?.pop();
    }
    if (braces?.length) unclosed.set(owner, new Set(braces));
}

// 先于 Marked 的 escape/emphasis 取走完整公式。围栏和反引号代码由 Marked 自己消费，
// 不做全文占位符替换。模板中只留下转义后的字面文本，不拼接 KaTeX HTML。
const mathExtension = {
    name: 'vchatMath',
    level: 'inline',
    start(src) { return src.indexOf('$'); },
    tokenizer(src, tokens) {
        if (src.startsWith('\\$')) return { type: 'vchatMath', raw: '\\$' };
        const expression = expressionAt(src, 0, tokens);
        if (expression) return { type: 'vchatMath', raw: src.slice(0, expression.end) };
    },
    renderer({ raw }) {
        if (raw === '\\$') return '<span>$</span>';
        return raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    },
};

// 与 NAS 的稳定切点一样，独占一行的 $$ / \[ 必须等到对应结束行。
// 同行完整公式也能在换行后结算；普通段内公式仍随段落一起排版。
const displayOpen = /^ {0,3}(\$\$|\\\[)[ \t]*(?:\n|$)/;
export function mathBoundary(line) {
    if (!/^ {0,3}[$\\]/.test(line)) return false;
    const open = displayOpen.exec(line);
    if (open) return open[1] === '$$' ? '$$' : '\\]';
    const text = line.trim();
    return expressionAt(text, 0, {})?.end === text.length;
}

// 多行显示公式里的空行不能被 Marked 当成段落分隔。保留原本的 p 和
// 转义文本结构，重建时仍只走 appendText 的 KaTeX / 失败原文分支。
const displayExtension = {
    name: 'vchatDisplay',
    level: 'block',
    start(src) {
        const index = src.search(/\n {0,3}(?:\$\$|\\\[)[ \t]*(?:\n|$)/);
        if (index >= 0) return index + 1;
    },
    tokenizer(src, tokens) {
        const open = displayOpen.exec(src);
        if (!open) return;
        const start = src.indexOf(open[1]);
        const expression = expressionAt(src, start, tokens);
        if (!expression) return;
        const { end } = expression;
        if (src.slice(src.lastIndexOf('\n', end - 1) + 1, end - 2).trim()) return;
        const after = /^[ \t]*(?:\n|$)/.exec(src.slice(end));
        if (!after) return;
        return { type: 'vchatDisplay', raw: src.slice(0, end + after[0].length), text: src.slice(start, end) };
    },
    renderer({ text }) { return `<p>${mathExtension.renderer({ raw: text })}</p>\n`; },
};

function parseTemplate(document, html) {
    const template = document.createElement('template');
    // Even an inert template checks style attributes against the host CSP.
    // Treat declarations as plain data; styleCard still validates every value.
    template.innerHTML = /\bstyle\s*=/i.test(html) ? html.replace(/<[a-z](?:[^<>"']|"[^"]*"|'[^']*')*>/gi,
        tag => tag.replace(/"[^"]*"|'[^']*'|\sstyle(?=\s*=)/gi,
            part => /^\s/.test(part) ? ' data-card-style' : part)) : html;
    return template.content;
}

function appendText(context, parent, node) {
    const text = node.data;
    const { document, katex } = context;
    const appendPlain = value => {
        if (value) parent.append(value.replace(/:[a-z0-9+_-]+:/g, key => EMOJI.get(key) ?? key));
    };
    let cursor = 0;
    for (let i = 0; i < text.length; i++) {
        if (text[i] !== '$' && text[i] !== '\\') continue;
        const expression = expressionAt(text, i, node);
        if (!expression) continue;
        const { source, displayMode, end } = expression;
        appendPlain(text.slice(cursor, i));
        try {
            // 与上游字符串缓存不同，按公式隔离宏，直接用本地 KaTeX 的 DOM API。
            const wrapper = document.createElement('span');
            katex.render(source, wrapper, {
                displayMode, trust: false, throwOnError: true, strict: 'ignore',
                macros: {},
            });
            parent.append(wrapper);
        } catch (error) {
            if (!(error instanceof katex.ParseError || error instanceof RangeError)) throw error;
            parent.append(text.slice(i, end));
        }
        cursor = end;
        i = end - 1;
    }
    appendPlain(text.slice(cursor));
}

// 高亮器的输出也不直接挂载。只接受纯文本与 hljs 词法 span，且必须能逐字还原源码。
function copyHighlight(document, from, to) {
    for (let node = from.firstChild; node; node = node.nextSibling) {
        if (node.nodeType === 3) {
            to.append(node.data);
        } else if (node.namespaceURI === HTML && node.localName === 'span') {
            const span = document.createElement('span');
            for (const name of node.classList) {
                if (/^hljs-[a-z0-9_-]+$/.test(name)) span.classList.add(name);
            }
            copyHighlight(document, node, span);
            to.append(span);
        }
    }
}

function codeLanguage(name) {
    return /^[a-z0-9_+#.-]+$/i.test(name) && hljs.getLanguage(name) ? name : null;
}

function highlight(document, text, language) {
    const result = hljs.highlight(text, { language, ignoreIllegals: true });
    const fragment = document.createDocumentFragment();
    copyHighlight(document, parseTemplate(document, result.value), fragment);
    return fragment.textContent === text ? fragment : null;
}

function colorCode(code, language) {
    const spans = highlight(code.ownerDocument, code.textContent, language);
    if (spans) {
        code.classList.add('hljs', 'language-' + language);
        code.replaceChildren(spans);
    }
}

function renderCode({ document }, node, block) {
    const code = document.createElement('code');
    code.textContent = node.textContent;
    const language = block && /^language-/i.test(node.className) && codeLanguage(node.className.slice('language-'.length));
    if (language) colorCode(code, language);
    return code;
}

// NAS streamManager.patchOpenCode：活动行只追加字面量；行完成后只高亮一次。
// 换行也是源码，不用占位符。关闭围栏时再由 Marked/hljs 恢复整块的跨行语法。
export function openCode(document, info, sandbox) {
    const pre = document.createElement('pre');
    pre.className = 'vcp-stream-code-block';
    const code = document.createElement('code');
    code.className = 'vcp-stream-code-lines';
    const language = codeLanguage(info.trim().split(/\s+/, 1)[0]);
    if (language) code.classList.add('hljs', 'language-' + language);
    pre.append(code);
    const newLine = () => {
        const span = document.createElement('span');
        span.className = 'vcp-stream-code-line';
        span.append(document.createTextNode(''));
        return span;
    };
    let line = newLine();
    code.append(line);
    function append(delta) {
        let start = 0, lines;
        for (let i = delta.indexOf('\n'); i !== -1; i = delta.indexOf('\n', start)) {
            line.firstChild.appendData(delta.slice(start, i));
            const text = line.firstChild.data;
            const cr = text.endsWith('\r');
            const source = cr ? text.slice(0, -1) : text;
            const spans = language && source && highlight(document, source, language);
            if (spans) line.replaceChildren(spans, cr ? '\r\n' : '\n');
            else line.firstChild.appendData('\n');
            line.dataset.vcpStreamCodeCompleted = 'true';
            line = newLine();
            (lines ??= document.createDocumentFragment()).append(line);
            start = i + 1;
        }
        if (start < delta.length) line.firstChild.appendData(delta.slice(start));
        if (lines) code.append(lines);
    }
    if (!sandbox) return { root: pre, append };

    const root = document.createElement('div');
    root.className = 'html-stream-stage';
    const head = document.createElement('div');
    head.className = 'html-stream-head';
    const count = document.createElement('span');
    count.className = 'html-stream-count';
    head.append('HTML · 实时构建交互沙箱', count);
    root.append(head, pre);
    const features = new Map([
        ['WebGL', /webgl/i], ['Canvas', /<canvas\b/i], ['CSS', /<style\b|\bstyle\s*=/i], ['交互脚本', /<script\b/i],
    ]);
    let frame, lineCount;
    function updateStage(delta) {
        // Include the unfinished token on the previous side of the chunk boundary.
        const sample = line.firstChild.data.slice(-'<script'.length) + delta;
        for (const [name, pattern] of features) {
            if (!pattern.test(sample)) continue;
            const badge = document.createElement('span');
            badge.className = 'html-stream-feature';
            badge.textContent = name;
            count.before(badge);
            features.delete(name);
        }
        append(delta);
        if (lineCount !== code.childElementCount) {
            lineCount = code.childElementCount;
            count.textContent = `${lineCount} 行`;
        }
        frame ??= requestAnimationFrame(() => {
            frame = null;
            if (pre.isConnected) pre.scrollTop = pre.scrollHeight;
        });
    }
    return { root, append: updateStage };
}

function previewBlock(document, pre) {
    const canvas = svgDrawing(document)(pre.textContent, true);
    if (!canvas) return pre;
    const block = document.createElement('div');
    block.className = 'svg-block';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    block.append(toggle, canvas, pre);
    showSource(block, false);
    toggle.addEventListener('click', () => showSource(block, pre.hidden));
    return block;
}

function showSource(block, source) {
    const [toggle, canvas, pre] = block.children;
    canvas.hidden = source;
    pre.hidden = !source;
    toggle.textContent = source ? '查看预览' : '查看源码';
}

// 终稿可能校正前面的列表或引用。只在同一行重排时对齐同序同标题/源码的控件，
// 先同步到离屏树再比较节点，展开、收起和查看源码都不算正文变化。
export function restoreControls(body, fragment) {
    for (const selector of ['details', '.svg-block', '.html-block']) {
        const previous = body.querySelectorAll(selector);
        if (!previous.length) continue;
        fragment.querySelectorAll(selector).forEach((block, i) => {
            const old = previous[i];
            if (!old) return;
            if (selector === 'details') {
                const summary = ':scope > summary';
                if (old.querySelector(summary)?.textContent === block.querySelector(summary)?.textContent) {
                    block.open = old.open;
                }
            } else if (!old.lastElementChild.hidden && old.lastElementChild.textContent === block.lastElementChild.textContent) {
                if (selector === '.html-block') block.querySelector('.html-source').click();
                else showSource(block, true);
            }
        });
    }
}

// Only simple tag and class rules enter the inert template. Class names and
// selectors never cross into chat; styleCard still checks each declaration.
function draftStyles(template) {
    const rules = new Map();
    for (const style of template.querySelectorAll('style')) {
        const css = style.textContent.replace(/\/\*[\s\S]*?\*\//g, '');
        for (const rule of css.split('}').slice(0, -1)) {
            const parts = rule.split('{');
            if (parts.length !== 2) continue;
            for (const name of parts[0].split(',')) {
                const selector = name.trim();
                if (!/^\.?[a-z_][\w-]*$/i.test(selector)) continue;
                const key = selector.startsWith('.') ? selector : selector.toLowerCase();
                if (!rules.has(key)) rules.set(key, []);
                rules.get(key).push(parts[1]);
            }
        }
    }
    if (!rules.size) return;
    for (const node of template.querySelectorAll('*')) {
        if (!STATIC_TAGS.has(node.localName)) continue;
        const styles = [rules.get(node.localName)];
        for (const name of node.classList) styles.push(rules.get('.' + name));
        if (styles.some(Boolean)) node.dataset.cardStyle = [...styles.flat(), node.dataset.cardStyle].join(';');
    }
}

export const interactiveHtml = /<!doctype\b|<html\b|<body\b|<canvas\b/i;

// Project the incomplete HTML into inert markup only. No fenced-code tokens,
// HTML guests, source actions or live script contexts are available here.
export function draftCard(document, html) {
    if (interactiveHtml.test(html)) return null;
    const card = document.createElement('div');
    card.className = 'visual-card';
    try {
        const template = parseTemplate(document, html);
        if (/<style\b/i.test(html)) draftStyles(template);
        rebuild({ document, katex, assistant: true, card: true, draft: true }, template, card);
    } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return null;
    }
    return card.textContent.trim() || card.querySelector('canvas, [style]') ? card : null;
}

// 只新建允许的 HTML 标签，不搬运模板节点、事件或命名空间。链接只保留可见内容。
function rebuild(context, from, to) {
    const { document } = context;
    for (let node = from.firstChild; node; node = node.nextSibling) {
        if (node.nodeType === 3) {
            appendText(context, to, node);
            continue;
        }
        if (node.nodeType !== 1) continue;
        if (context.assistant && node.localName === 'svg' && node.namespaceURI === 'http://www.w3.org/2000/svg') {
            const xml = new XMLSerializer().serializeToString(node);
            const drawing = svgDrawing(document)(xml, !context.draft);
            to.append(drawing ?? document.createTextNode(xml));
            continue;
        }
        if (node.namespaceURI !== HTML) continue;
        const tag = node.localName;
        if (tag === 'details' || tag === 'summary') {
            if (!context.assistant || (tag === 'summary' && to.localName !== 'details')) {
                rebuild(context, node, to);
                continue;
            }
            const element = document.createElement(tag);
            if (tag === 'details' && node.hasAttribute('open')) element.open = true;
            rebuild(context, node, element);
            to.append(element);
        } else if (tag === 'a') {
            rebuild(context, node, to);
        } else if (tag === 'pre') {
            const pre = document.createElement('pre');
            const kind = context.fences?.get(node.dataset.preview);
            if (kind === 'html' && document.defaultView.foldPreview?.inlineHtml) {
                const code = document.createElement('code');
                code.textContent = node.textContent;
                pre.append(code);
                to.append(htmlBlock(document, pre, () => colorCode(code, 'html')));
                continue;
            }
            const child = node.firstChild;
            if (child?.namespaceURI === HTML && child.localName === 'code' && !child.nextSibling) {
                pre.append(renderCode(context, child, true));
            } else {
                pre.textContent = node.textContent;
            }
            to.append(kind === 'svg' ? previewBlock(document, pre) : pre);
        } else if (tag === 'code') {
            to.append(renderCode(context, node, false));
        } else if (tag === 'button' && context.card && !context.draft && to.lastElementChild?.localName === 'code' &&
                   /^(?:复制(?:链接|地址|代码|确认链接)?|copy)$/i.test(node.textContent.trim())) {
            to.append(copyControl(to.lastElementChild));
        } else if (STATIC_TAGS.has(tag)) {
            const element = document.createElement(tag);
            const card = context.assistant && !context.card && node.hasAttribute('data-card-style') &&
                ['div', 'section', 'article', 'figure', 'aside', 'main'].includes(tag);
            if (card) element.className = 'visual-card';
            if (card || context.card) styleCard(node, element);
            if (tag === 'ol' && node.hasAttribute('start')) element.start = node.start;
            if ((tag === 'th' || tag === 'td') && ['left', 'center', 'right'].includes(node.align)) {
                element.align = node.align;
            }
            rebuild(card ? { ...context, card: true } : context, node, element);
            to.append(element);
        } else if (tag === 'img') {
            if (node.alt) to.append(node.alt);
        } else if (!['script', 'style', 'iframe', 'object', 'embed', 'template', 'noscript'].includes(tag)) {
            to.append(node.textContent);
        }
    }
}

// 每个页面只装配一次。缺失本地资源是装配错误，不应悄悄关闭富文本。
const { marked, hljs, katex } = globalThis;
const parser = applyMarkdownPolicy(new marked.Marked());
parser.use({
    breaks: true,
    extensions: [mathExtension, displayExtension],
    renderer: {
        // 原生 HTML 可以伪造 language-svg，不能凭 class 或固定属性开启交互。
        code(token) {
            const fences = this.options.fences;
            if (!fences) return false;
            const kind = /^(?:xml|image\/svg\+xml)?$/i.test(token.lang) && /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(token.text)
                ? 'svg' : token.lang.toLowerCase();
            if (kind !== 'svg' && kind !== 'html') return false;
            const open = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw);
            const close = /\n {0,3}(`{3,}|~{3,})[ \t\n]*$/.exec(token.raw);
            if (!open || !close?.[1].startsWith(open[1])) return false;
            const key = crypto.randomUUID();
            fences.set(key, kind);
            return marked.Renderer.prototype.code.call(this, token).replace('<pre>', `<pre data-preview="${key}">`);
        },
        // 静态消息只保留任务状态，不引入可交互的 input。
        checkbox({ checked }) { return checked ? '[x] ' : '[ ] '; },
        text(token) {
            // Marked 已解码普通文本中的实体。像转义美元一样隔开字面分隔符，
            // 避免模板重建时跨它们启动公式；真正的公式已由 mathExtension 分词。
            if (token.tokens || token.escaped || token.raw === token.text || !token.raw.includes('&')) return false;
            return marked.Renderer.prototype.text.call(this, token).replace(/[$\\]/g, '<span>$&</span>');
        },
    },
});

// 用 Marked 自身判断列数、转义管道和表格终点。后续只给它空列头、
// 原始对齐行和新增行；不把已有单元格再送进内联分词、KaTeX 或 DOM。
export function openTable(document, header, separator) {
    const context = { document, katex, assistant: true };
    function parse(source, row) {
        try {
            const [token] = parser.lexer(source);
            if (token?.type !== 'table' || (row && !token.rows.length)) return;
            if (row) token.header = [];
            const template = parseTemplate(document, parser.parser([token]));
            const fragment = document.createDocumentFragment();
            rebuild(context, row ? template.querySelector('tbody') : template, fragment);
            return { fragment, columns: token.align.length };
        } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            // 未能解析的行交还给普通尾稿，不能丢失原文。
        }
    }
    const head = parse(header + '\n' + separator, false);
    if (!head) return;
    const schema = '|' + ' |'.repeat(head.columns) + '\n' + separator + '\n';
    const table = head.fragment.firstElementChild;
    if (table?.localName !== 'table') return;
    function append(line) {
        const row = parse(schema + line, true);
        if (!row) return false;
        (table.tBodies[0] ?? table.createTBody()).append(row.fragment);
        return true;
    }
    return { fragment: head.fragment, table, append };
}

/** 用户仅静态正文；助手的完整块与终稿共享同一套净化策略。 */
export function renderContent(document, text, role) {
    const fragment = document.createDocumentFragment();
    // 保守子集：首字符非空格，只含非 ASCII、字母数字和无语法的标点。
    // 与 Marked 单段落输出一致，包括段落后的换行；不拼接 HTML。
    if (/^[A-Za-z0-9\u0080-\uFFFF][ A-Za-z0-9,;!?\u0080-\uFFFF]*$/.test(text)) {
        const paragraph = document.createElement('p');
        paragraph.textContent = text;
        fragment.append(paragraph, '\n');
        return fragment;
    }
    try {
        const assistant = role === 'assistant';
        const fences = assistant ? new Map() : null;
        const template = parseTemplate(document, parser.parse(text, { fences }));
        rebuild({ document, katex, fences, assistant }, template, fragment);
    } catch (error) {
        // 极深的 Markdown 嵌套可能耗尽解析器调用栈，安全保留完整原文。
        if (!(error instanceof RangeError)) throw error;
        fragment.textContent = text;
    }
    return fragment;
}
