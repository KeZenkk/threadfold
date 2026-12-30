// modules/renderer/vcpRootIncrementalStream.js
// 通感大卡片 (#vcp-root) 全栈分层闭合子树增量锁定 + 终态原地零重绘转正引擎（带残缺标签自动回退保护锁）

const MAX_VCP_ROOT_CHARS = 256 * 1024;
const MAX_TAG_STACK_DEPTH = 128;

const HTML_VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

const RAW_TEXT_TAGS = new Set(['style', 'script']);

// 零分配快速预筛：仅当新增片段出现协议触发字符（` ~ [ $ \ 或 <<< / <think / <thought）时才调用重型多行正则
function mayContainUnsafeConstruct(text, start) {
    const len = text.length;
    for (let i = start; i < len; i++) {
        const code = text.charCodeAt(i);
        // ` (96), ~ (126), [ (91), $ (36), \ (92)
        if (code === 96 || code === 126 || code === 91 || code === 36 || code === 92) {
            return true;
        }
        // < (60): 仅检查 <<< 或 <think / <thought (忽略普通 HTML 标签)
        if (code === 60 && i + 2 < len) {
            const c1 = text.charCodeAt(i + 1);
            if (c1 === 60) return true; // <<
            if ((c1 === 116 || c1 === 84) && (text.charCodeAt(i + 2) === 104 || text.charCodeAt(i + 2) === 72)) {
                return true; // <th...
            }
        }
    }
    return false;
}
const UNSAFE_PROTOCOL_OR_MARKDOWN_RE = /<<<\[|\[\[VCP调用结果信息汇总:|\[本轮工具调用摘要:\]|\[--- VCP元思考链|<<<DailyNote|<think(?:ing)?\b|<thought(?:s)?\b|^[ \t]{0,3}(?:`{3,}|~{3,})|`[ \t]*<|\$\$|\\\[|\\\(/im;

const VCP_ROOT_ID_RE = /\bid\s*=\s*(?:"vcp-root"|'vcp-root')(?=[\s/>])/i;

function findHtmlTagEnd(text, tagStart) {
    let quote = null;
    for (let i = tagStart + 1; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '>') return i;
    }
    return -1;
}

function isAsciiWhitespace(code) {
    return code === 32 || code === 9 || code === 10 || code === 13;
}

function isTagNameStart(code) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code) {
    return (code >= 65 && code <= 90)
        || (code >= 97 && code <= 122)
        || (code >= 48 && code <= 57)
        || code === 45
        || code === 58;
}

function parseStrictHtmlTag(text, tagStart) {
    if (
        text.charCodeAt(tagStart + 1) === 33
        && text.charCodeAt(tagStart + 2) === 45
        && text.charCodeAt(tagStart + 3) === 45
    ) {
        const end = text.indexOf('-->', tagStart + 4);
        if (end === -1) return { type: 'incomplete' };
        return { type: 'comment', tagEnd: end + 2 };
    }
    const tagEnd = findHtmlTagEnd(text, tagStart);
    if (tagEnd === -1) return { type: 'incomplete' };

    let p = tagStart + 1;
    let endTrim = tagEnd;
    while (p < endTrim && isAsciiWhitespace(text.charCodeAt(p))) p++;
    while (endTrim > p && isAsciiWhitespace(text.charCodeAt(endTrim - 1))) endTrim--;
    if (p >= endTrim) return { type: 'malformed', tagEnd };

    const first = text.charCodeAt(p);
    if (first === 33 || first === 63) {
        return { type: 'declaration', tagEnd };
    }
    const isClosing = first === 47;
    if (isClosing) {
        p++;
        while (p < endTrim && isAsciiWhitespace(text.charCodeAt(p))) p++;
    }
    if (p >= endTrim || !isTagNameStart(text.charCodeAt(p))) {
        return { type: 'malformed', tagEnd };
    }
    const nameStart = p;
    p++;
    while (p < endTrim && isTagNameChar(text.charCodeAt(p))) p++;
    const name = text.slice(nameStart, p).toLowerCase();

    if (isClosing) {
        if (p !== endTrim) return { type: 'malformed', tagEnd };
        return { type: 'tag', name, tagEnd, isClosing: true, isSelfClosing: false };
    }
    if (p < endTrim) {
        const nextCode = text.charCodeAt(p);
        if (!isAsciiWhitespace(nextCode) && nextCode !== 47) {
            return { type: 'malformed', tagEnd };
        }
    }
    const isSelfClosing = text.charCodeAt(endTrim - 1) === 47;
    return {
        type: 'tag',
        name,
        tagEnd,
        isClosing: false,
        isSelfClosing,
        rawTag: isSelfClosing ? '' : text.slice(tagStart, tagEnd + 1)
    };
}

export function createVcpRootIncrementalState() {
    const state = {
        initialized: false,
        eligible: null,
        fallback: false,
        fallbackReason: '',
        epoch: null,
        lastText: '',
        lastLen: 0,
        lastHeadCode: -1,
        lastMidCode: -1,
        lastTailCode: -1,
        scanPos: 0,
        textCursor: 0,
        openRawTagStart: -1,
        stack: [],
        svgDepth: 0,
        ops: [],
        appliedOpIndex: 0,
        rootOpenStart: -1,
        rootOpenEnd: -1,
        rootOpenTag: '',
        rootClosed: false,
        rootCloseStart: -1,
        rootCloseEnd: -1,
        extractedStyleBlocks: [],
        compiledStyleCount: 0,
        compiledCssChunks: [],
        deferredScripts: [],
        rootEl: null,
        domStack: [],
        livePreviewNodes: [],
        lastLiveText: '',
        ownerTailRoot: null,
        scopeId: null,
        stats: {
            frames: 0,
            parseTimeMs: 0,
            incrementalCharsParsed: 0,
            lockedBlocksCommitted: 0,
            styleBlocksCompiled: 0,
            terminalAdoptedInPlace: false
        }
    };

    function resetForRevision(newEpoch = null) {
        state.initialized = false;
        state.eligible = null;
        state.fallback = false;
        state.fallbackReason = '';
        state.epoch = newEpoch;
        state.lastText = '';
        state.lastLen = 0;
        state.lastHeadCode = -1;
        state.lastMidCode = -1;
        state.lastTailCode = -1;
        state.scanPos = 0;
        state.textCursor = 0;
        state.openRawTagStart = -1;
        state.stack.length = 0;
        state.svgDepth = 0;
        state.ops.length = 0;
        state.appliedOpIndex = 0;
        state.rootOpenStart = -1;
        state.rootOpenEnd = -1;
        state.rootOpenTag = '';
        state.rootClosed = false;
        state.rootCloseStart = -1;
        state.rootCloseEnd = -1;
        state.extractedStyleBlocks.length = 0;
        state.compiledStyleCount = 0;
        state.compiledCssChunks.length = 0;
        state.deferredScripts.length = 0;
        state.rootEl = null;
        state.domStack.length = 0;
        state.livePreviewNodes.length = 0;
        state.lastLiveText = '';
        state.ownerTailRoot = null;
    }

    function markFallback(reason) {
        state.fallback = true;
        state.fallbackReason = reason;
        return state;
    }

    function emitChunk(start, end) {
        if (end <= start) return;
        const last = state.ops.length > state.appliedOpIndex ? state.ops[state.ops.length - 1] : null;
        if (last && last.type === 'chunk' && last.end === start && last.inSvg === (state.svgDepth > 0)) {
            last.end = end;
            return;
        }
        state.ops.push({ type: 'chunk', start, end, inSvg: state.svgDepth > 0 });
    }

    function advance(text, epoch = null) {
        const t0 = performance.now();
        try {
            if (typeof text !== 'string') return markFallback('non-string');
            if (epoch !== null && state.epoch !== null && epoch !== state.epoch) {
                resetForRevision(epoch);
            } else if (epoch !== null && state.epoch === null) {
                state.epoch = epoch;
            }

            if (state.lastLen > 0) {
                const prevLen = state.lastLen;
                const prevMid = prevLen >> 1;
                if (
                    text.length < prevLen
                    || text.charCodeAt(0) !== state.lastHeadCode
                    || text.charCodeAt(prevMid) !== state.lastMidCode
                    || text.charCodeAt(prevLen - 1) !== state.lastTailCode
                    || (epoch === null && !text.startsWith(state.lastText))
                ) {
                    resetForRevision(epoch);
                }
            }

            const recordTextAnchors = () => {
                state.lastText = text;
                state.lastLen = text.length;
                if (text.length > 0) {
                    state.lastHeadCode = text.charCodeAt(0);
                    state.lastMidCode = text.charCodeAt(text.length >> 1);
                    state.lastTailCode = text.charCodeAt(text.length - 1);
                }
            };

            if (state.fallback || state.eligible === false) {
                recordTextAnchors();
                return state;
            }

            if (text.length > MAX_VCP_ROOT_CHARS) {
                recordTextAnchors();
                return markFallback('oversized');
            }

            const checkFrom = Math.max(0, state.lastLen - 32);
            if (mayContainUnsafeConstruct(text, checkFrom) && UNSAFE_PROTOCOL_OR_MARKDOWN_RE.test(text.slice(checkFrom))) {
                recordTextAnchors();
                return markFallback('protocol-or-markdown-fence');
            }

            if (!state.initialized) {
                let wsEnd = 0;
                while (wsEnd < text.length && (text[wsEnd] === ' ' || text[wsEnd] === '\t' || text[wsEnd] === '\r' || text[wsEnd] === '\n')) {
                    wsEnd++;
                }
                if (wsEnd >= text.length) {
                    state.lastText = text;
                    return state;
                }
                if (text[wsEnd] !== '<') {
                    state.eligible = false;
                    state.lastText = text;
                    return state;
                }
                const lineStart = wsEnd === 0 ? 0 : text.lastIndexOf('\n', wsEnd - 1) + 1;
                if (text.slice(lineStart, wsEnd).trim() !== '') {
                    state.eligible = false;
                    state.lastText = text;
                    return state;
                }
                const probe = text.slice(wsEnd, Math.min(text.length, wsEnd + 16));
                if (probe.length < 5 && '<div'.startsWith(probe.toLowerCase())) {
                    state.lastText = text;
                    return state;
                }
                if (!/^<div(?=[\s>])/i.test(probe)) {
                    state.eligible = false;
                    state.lastText = text;
                    return state;
                }
                const rootToken = parseStrictHtmlTag(text, wsEnd);
                if (rootToken.type === 'incomplete') {
                    state.lastText = text;
                    return state;
                }
                if (rootToken.type !== 'tag' || rootToken.isClosing || rootToken.isSelfClosing || !VCP_ROOT_ID_RE.test(rootToken.rawTag)) {
                    state.eligible = false;
                    state.lastText = text;
                    return state;
                }
                state.initialized = true;
                state.eligible = true;
                state.rootOpenStart = wsEnd;
                state.rootOpenEnd = rootToken.tagEnd + 1;
                state.rootOpenTag = rootToken.rawTag;
                state.stack.push('div');
                state.scanPos = state.rootOpenEnd;
                state.textCursor = state.rootOpenEnd;
            }

            let cursor = state.scanPos;
            state.openRawTagStart = -1;

            while (cursor < text.length) {
                if (state.rootClosed) {
                    if (text.slice(cursor).trim() !== '') {
                        state.lastText = text;
                        return markFallback('trailing-content-after-root');
                    }
                    cursor = text.length;
                    break;
                }

                const lt = text.indexOf('<', cursor);
                if (lt === -1) {
                    cursor = text.length;
                    break;
                }

                const token = parseStrictHtmlTag(text, lt);
                if (token.type === 'incomplete') {
                    cursor = lt;
                    break;
                }
                if (token.type === 'malformed') {
                    state.lastText = text;
                    return markFallback('malformed-html-tag');
                }
                if (token.type === 'comment' || token.type === 'declaration') {
                    emitChunk(state.textCursor, lt);
                    cursor = token.tagEnd + 1;
                    state.textCursor = cursor;
                    continue;
                }

                const { name, tagEnd, isClosing, isSelfClosing, rawTag } = token;

                if (isClosing) {
                    if (state.stack.length === 0 || state.stack[state.stack.length - 1] !== name) {
                        state.lastText = text;
                        return markFallback(`mismatched-closing-tag:${name}`);
                    }
                    emitChunk(state.textCursor, lt);
                    state.stack.pop();
                    const afterTag = tagEnd + 1;
                    cursor = afterTag;
                    state.textCursor = afterTag;

                    if (name === 'svg' && state.svgDepth > 0) {
                        state.svgDepth--;
                    }

                    if (state.stack.length === 0) {
                        state.rootClosed = true;
                        state.rootCloseStart = lt;
                        state.rootCloseEnd = afterTag;
                    } else {
                        state.ops.push({ type: 'close', name });
                        state.stats.lockedBlocksCommitted++;
                    }
                    continue;
                }

                if (RAW_TEXT_TAGS.has(name)) {
                    emitChunk(state.textCursor, lt);
                    state.textCursor = lt;
                    if (isSelfClosing) {
                        cursor = tagEnd + 1;
                        state.textCursor = cursor;
                        continue;
                    }
                    const closeRe = name === 'style' ? /<\/style\s*>/ig : /<\/script\s*>/ig;
                    closeRe.lastIndex = tagEnd + 1;
                    const closeMatch = closeRe.exec(text);
                    if (!closeMatch) {
                        // 未闭合的 <style> / <script> 严禁进入实时 DOM 解析！停在起点等待闭合帧。
                        state.openRawTagStart = lt;
                        cursor = lt;
                        break;
                    }
                    const closeEnd = closeMatch.index + closeMatch[0].length;
                    if (name === 'style') {
                        state.extractedStyleBlocks.push(text.slice(lt, closeEnd));
                    } else {
                        state.ops.push({ type: 'script-placeholder', rawScriptHtml: text.slice(lt, closeEnd) });
                    }
                    cursor = closeEnd;
                    state.textCursor = closeEnd;
                    state.stats.lockedBlocksCommitted++;
                    continue;
                }

                if (isSelfClosing || HTML_VOID_TAGS.has(name)) {
                    const afterVoid = tagEnd + 1;
                    emitChunk(state.textCursor, afterVoid);
                    cursor = afterVoid;
                    state.textCursor = afterVoid;
                    state.stats.lockedBlocksCommitted++;
                    continue;
                }

                // 普通开标签：先把前面紧邻的文本固化，再推入 open 指令压栈
                emitChunk(state.textCursor, lt);
                const isSvgTag = name === 'svg' || state.svgDepth > 0;
                if (name === 'svg') state.svgDepth++;
                state.stack.push(name);
                if (state.stack.length > MAX_TAG_STACK_DEPTH) {
                    state.lastText = text;
                    return markFallback('max-depth-exceeded');
                }
                state.ops.push({ type: 'open', name, rawTag, inSvg: isSvgTag });
                cursor = tagEnd + 1;
                state.textCursor = cursor;
            }

            state.scanPos = cursor;
            recordTextAnchors();
            return state;
        } finally {
            state.stats.parseTimeMs += performance.now() - t0;
        }
    }

    state.advance = advance;
    state.reset = resetForRevision;
    return state;
}

function parseFragmentNodes(doc, html, inSvg = false) {
    const tpl = doc.createElement('template');
    if (inSvg) {
        tpl.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg">${html}</svg>`;
        const svgWrapper = tpl.content.firstElementChild;
        const frag = doc.createDocumentFragment();
        if (svgWrapper) {
            while (svgWrapper.firstChild) frag.appendChild(svgWrapper.firstChild);
        }
        return frag;
    }
    tpl.innerHTML = html;
    return tpl.content;
}

function createShellElementFromOpenTag(doc, rawOpenTag, tagName, inSvg) {
    const closedHtml = `${rawOpenTag}</${tagName}>`;
    const frag = parseFragmentNodes(doc, closedHtml, inSvg && tagName !== 'svg');
    return frag.firstElementChild;
}

function clearLivePreview(state) {
    if (!state.livePreviewNodes.length) return;
    for (let i = 0; i < state.livePreviewNodes.length; i++) {
        state.livePreviewNodes[i].remove?.();
    }
    state.livePreviewNodes.length = 0;
    state.lastLiveText = '';
}

function decodeBasicHtmlEntities(raw) {
    if (raw.indexOf('&') === -1) return raw;
    return raw
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, '\u00A0')
        .replace(/&amp;/g, '&');
}

function applyPendingOps(state, text, doc, helpers, includeScripts = false) {
    while (state.appliedOpIndex < state.ops.length) {
        const op = state.ops[state.appliedOpIndex++];
        const currentParent = state.domStack[state.domStack.length - 1] || state.rootEl;
        if (!currentParent) break;

        if (op.type === 'open') {
            const el = createShellElementFromOpenTag(doc, op.rawTag, op.name, op.inSvg);
            if (!el) continue;
            state.stats.incrementalCharsParsed += op.rawTag.length;
            currentParent.appendChild(el);
            state.domStack.push(el);
            continue;
        }

        if (op.type === 'close') {
            if (state.domStack.length > 1) {
                const finished = state.domStack.pop();
                helpers.processImages?.(finished);
            }
            continue;
        }

        if (op.type === 'chunk') {
            const rawSlice = text.slice(op.start, op.end);
            if (!rawSlice) continue;
            // 纯文本快通道：无 '<' 标签时直接 createTextNode，零 HTML 解析器开销！
            if (rawSlice.indexOf('<') === -1) {
                currentParent.appendChild(doc.createTextNode(decodeBasicHtmlEntities(rawSlice)));
                continue;
            }
            const html = helpers.prepareFragmentHtml ? helpers.prepareFragmentHtml(rawSlice) : rawSlice;
            state.stats.incrementalCharsParsed += html.length;
            const frag = parseFragmentNodes(doc, html, op.inSvg);
            currentParent.appendChild(frag);
            helpers.processImages?.(currentParent);
            continue;
        }

        if (op.type === 'script-placeholder') {
            if (includeScripts) {
                const frag = parseFragmentNodes(doc, op.rawScriptHtml, false);
                currentParent.appendChild(frag);
            } else {
                // 流式期间记录锚点注释，终态原地转正时精准替换为 <script> 节点以供 animation.js 执行
                const anchor = doc.createComment('vcp-deferred-script');
                currentParent.appendChild(anchor);
                state.deferredScripts.push({ anchor, rawScriptHtml: op.rawScriptHtml });
            }
        }
    }
}

function mountInitialRootShell(state, text, doc, helpers) {
    const rootEl = createShellElementFromOpenTag(doc, state.rootOpenTag, 'div', false);
    if (!rootEl) return null;
    state.rootEl = rootEl;
    state.domStack.length = 0;
    state.domStack.push(rootEl);
    state.livePreviewNodes.length = 0;
    state.lastLiveText = '';
    state.deferredScripts.length = 0;
    state.appliedOpIndex = 0;
    applyPendingOps(state, text, doc, helpers, false);
    return rootEl;
}

function syncScopedStyles(state, scopeId, messageItem, helpers) {
    let cssChanged = scopeId !== state.scopeId;
    if (cssChanged) {
        state.scopeId = scopeId;
        state.compiledCssChunks.length = 0;
        state.compiledStyleCount = 0;
    }
    while (state.compiledStyleCount < state.extractedStyleBlocks.length) {
        const rawStyle = state.extractedStyleBlocks[state.compiledStyleCount++];
        helpers.extractScopedCss?.(rawStyle, scopeId, messageItem, state.compiledCssChunks);
        state.stats.styleBlocksCompiled++;
        cssChanged = true;
    }
    if (cssChanged) {
        helpers.publishScopedCss?.(state.compiledCssChunks, scopeId, messageItem);
    }
}

export function renderVcpRootIncrementalFrame(state, text, tailRoot, helpers) {
    if (!state || state.fallback || state.eligible !== true || !state.initialized || !tailRoot) {
        return false;
    }
    const doc = tailRoot.ownerDocument;
    const scopeId = helpers.scopeId || null;
    const messageItem = helpers.messageItem || null;

    if (messageItem) {
        messageItem.dataset.vcpHtmlScopeCandidate = 'true';
        if (state.extractedStyleBlocks.length === 0) {
            messageItem.dataset.vcpInlineHtmlScoped = 'true';
        } else {
            delete messageItem.dataset.vcpInlineHtmlScoped;
        }
    }

    syncScopedStyles(state, scopeId, messageItem, helpers);

    if (!state.rootEl || state.ownerTailRoot !== tailRoot || state.rootEl.parentNode !== tailRoot) {
        const rebuilt = mountInitialRootShell(state, text, doc, helpers);
        if (!rebuilt) {
            state.fallback = true;
            return false;
        }
        tailRoot.replaceChildren(rebuilt);
        state.ownerTailRoot = tailRoot;
    } else if (state.appliedOpIndex < state.ops.length) {
        clearLivePreview(state);
        applyPendingOps(state, text, doc, helpers, false);
    }

    // 活跃叶子纯文本逐字流式生长（未闭合的 <style>/<script> 与残缺 '<tag' 标签不入 DOM）
    const activeEnd = state.openRawTagStart >= 0
        ? state.openRawTagStart
        : (state.rootClosed ? state.rootCloseStart : state.scanPos);
    const liveSlice = activeEnd > state.textCursor ? text.slice(state.textCursor, activeEnd) : '';

    state.stats.frames++;
    if (liveSlice === state.lastLiveText) {
        return true;
    }

    if (!liveSlice) {
        clearLivePreview(state);
        return true;
    }

    const activeParent = state.domStack[state.domStack.length - 1] || state.rootEl;
    if (liveSlice.indexOf('<') === -1) {
        const decoded = decodeBasicHtmlEntities(liveSlice);
        if (state.livePreviewNodes.length === 1 && state.livePreviewNodes[0].nodeType === 3 && state.livePreviewNodes[0].parentNode === activeParent) {
            state.livePreviewNodes[0].nodeValue = decoded;
        } else {
            clearLivePreview(state);
            const textNode = doc.createTextNode(decoded);
            activeParent.appendChild(textNode);
            state.livePreviewNodes.push(textNode);
        }
        state.lastLiveText = liveSlice;
        return true;
    }

    clearLivePreview(state);
    const html = helpers.prepareFragmentHtml ? helpers.prepareFragmentHtml(liveSlice) : liveSlice;
    state.stats.incrementalCharsParsed += html.length;
    const frag = parseFragmentNodes(doc, html, state.svgDepth > 0);
    const added = Array.from(frag.childNodes);
    activeParent.appendChild(frag);
    for (let i = 0; i < added.length; i++) state.livePreviewNodes.push(added[i]);
    state.lastLiveText = liveSlice;
    return true;
}

export function tryAdoptVcpRootTerminalInPlace(state, preparedText, contentDiv, messageItem, helpers) {
    if (!state || state.fallback || state.eligible !== true || !state.initialized) return false;
    if (!state.rootEl || !contentDiv || !contentDiv.contains(state.rootEl)) return false;
    if (typeof preparedText !== 'string') return false;

    state.advance(preparedText, state.epoch);
    if (state.fallback || !state.rootClosed) return false;
    if (preparedText.slice(state.rootCloseEnd).trim() !== '') return false;

    const doc = contentDiv.ownerDocument;
    const scopeId = messageItem?.id || null;
    syncScopedStyles(state, scopeId, messageItem, helpers);

    clearLivePreview(state);
    applyPendingOps(state, preparedText, doc, helpers, true);

    // 还原流式期间暂存的 <script> 节点到原位，供终态 animation.js 零漏判提取执行
    for (let i = 0; i < state.deferredScripts.length; i++) {
        const { anchor, rawScriptHtml } = state.deferredScripts[i];
        if (anchor.parentNode) {
            const frag = parseFragmentNodes(doc, rawScriptHtml, false);
            anchor.parentNode.replaceChild(frag, anchor);
        }
    }
    state.deferredScripts.length = 0;

    if (messageItem) {
        messageItem.dataset.vcpHtmlScopeCandidate = 'true';
        if (state.extractedStyleBlocks.length === 0) {
            messageItem.dataset.vcpInlineHtmlScoped = 'true';
        } else {
            delete messageItem.dataset.vcpInlineHtmlScoped;
        }
    }

    contentDiv.replaceChildren(state.rootEl);
    state.stats.terminalAdoptedInPlace = true;
    return true;
}
