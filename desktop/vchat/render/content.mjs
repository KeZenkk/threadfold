// 改编自 lioensky/VCPChat @ 0f2b17ca3f55477ca3a1b3a6a3edcd3c44e66d29
// modules/renderer/{renderTemplateCompiler,mathRenderer}.js
// CC BY-NC-SA 4.0 https://creativecommons.org/licenses/by-nc-sa/4.0/
import { applyMarkdownPolicy } from './vendor/markdownPolicy.mjs';

const HTML = 'http://www.w3.org/1999/xhtml';
const STATIC_TAGS = new Set([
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

function parseTemplate(document, html) {
    const template = document.createElement('template');
    template.innerHTML = html;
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

function renderCode(context, node, block) {
    const { document, hljs } = context;
    const code = document.createElement('code');
    const text = node.textContent;
    const language = block && /^language-([a-z0-9_+#.-]+)$/i.exec(node.className)?.[1];
    if (language && hljs.getLanguage(language)) {
        const result = hljs.highlight(text, { language, ignoreIllegals: true });
        copyHighlight(document, parseTemplate(document, result.value), code);
        if (code.textContent === text) {
            code.classList.add('hljs', 'language-' + language);
            return code;
        }
    }
    code.textContent = text;
    return code;
}

// 只新建允许的 HTML 标签，不搬运模板节点、属性或命名空间。链接只保留可见内容。
function rebuild(context, from, to) {
    const { document } = context;
    for (let node = from.firstChild; node; node = node.nextSibling) {
        if (node.nodeType === 3) {
            appendText(context, to, node);
            continue;
        }
        if (node.nodeType !== 1 || node.namespaceURI !== HTML) continue;
        const tag = node.localName;
        if (tag === 'a' || tag === 'details' || tag === 'summary') {
            rebuild(context, node, to);
        } else if (tag === 'pre') {
            const pre = document.createElement('pre');
            const child = node.firstChild;
            if (child?.namespaceURI === HTML && child.localName === 'code' && !child.nextSibling) {
                pre.append(renderCode(context, child, true));
            } else {
                pre.textContent = node.textContent;
            }
            to.append(pre);
        } else if (tag === 'code') {
            to.append(renderCode(context, node, false));
        } else if (STATIC_TAGS.has(tag)) {
            const element = document.createElement(tag);
            if (tag === 'ol' && node.hasAttribute('start')) element.start = node.start;
            if ((tag === 'th' || tag === 'td') && ['left', 'center', 'right'].includes(node.align)) {
                element.align = node.align;
            }
            rebuild(context, node, element);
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
    extensions: [mathExtension],
    renderer: {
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

/** 只供用户消息与已提交的回答调用。 */
export function renderContent(document, text) {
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
        const template = parseTemplate(document, parser.parse(text));
        rebuild({ document, hljs, katex }, template, fragment);
    } catch (error) {
        // 极深的 Markdown 嵌套可能耗尽解析器调用栈，安全保留完整原文。
        if (!(error instanceof RangeError)) throw error;
        fragment.textContent = text;
    }
    return fragment;
}
