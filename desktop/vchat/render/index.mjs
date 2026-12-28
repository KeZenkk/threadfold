import { createMessageSkeleton, disposeMessageMedia, sameRowImages, setMessageImages, setMessageState } from './bubble.mjs';
import { draftCard, interactiveHtml, mathBoundary, openCode, openTable, renderContent, restoreControls } from './content.mjs';
import { svgDrawing } from './svg.mjs';

/** @typedef {{scope:string, runId:string, role:'user'|'assistant', text:string, state:string, activity?:string, failure?:string}} Row */
const key = row => JSON.stringify([row.scope, row.runId, row.role]);
const sameKey = (a, b) => a.scope === b.scope && a.runId === b.runId && a.role === b.role;
const rich = row => row.role === 'user' || row.state === 'completed';

// 参考 VCPChat modules/renderer/streamStableBoundary.js 的 HTML 岛语义。
// 这里只判稳定切点；属性、内容的解析与净化仍只由 content.mjs 负责。
function scanDetails(stream, line, partial = false) {
  let { depth, tag, quote } = stream;
  if (!tag && !line.includes('<')) return false;
  const tokens = /<!--|<\/?[a-z][\w:-]*(?=[\s/>]|$)|`+|\\[\\`<]/gi;
  let closed = 0, ticks = 0;
  for (let i = 0; i < line.length;) {
    if (!tag) {
      tokens.lastIndex = i;
      const match = tokens.exec(line);
      if (!match) break;
      i = tokens.lastIndex;
      const token = match[0];
      if (token[0] === '`') {
        if (!ticks || ticks === token.length) ticks = ticks ? 0 : token.length;
        continue;
      }
      if (ticks || token[0] !== '<') continue;
      tag = token.toLowerCase();
    }
    if (tag === '<!--') {
      const end = line.indexOf('-->', i);
      if (end < 0) break;
      i = end + 3;
      tag = null;
      continue;
    }
    for (; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') {
        if (tag === '<details') depth++;
        if (tag === '</details' && depth && --depth === 0) closed = i + 1;
        tag = null;
        i++;
        break;
      }
    }
  }
  // 末行只消费到最外层闭合，之后的文字仍属于未定尾稿。
  if (partial) {
    if (closed) {
      stream.depth = 0;
      stream.tag = stream.quote = null;
    }
    return closed;
  }
  // a<b 等比较式不应让无关的未闭合标签锁住整个后续回答。
  if (!quote && tag !== '<!--' && tag !== '<details' && tag !== '</details') tag = null;
  stream.depth = depth;
  stream.tag = tag;
  stream.quote = quote;
  return closed;
}

// line 是下一行起点；end 之前已经排版。只消费新完成的行，未决行不送进解析器。
function advance(stream, text, from, doc, role) {
  let blocks, end = stream.end;
  function commit(to) {
    if (to > stream.end) {
      const fragment = renderContent(doc, text.slice(stream.end, to), role);
      if (blocks) blocks.append(fragment);
      else blocks = fragment;
    }
    stream.end = to;
  }
  for (let i = text.indexOf('\n', from); i !== -1; i = text.indexOf('\n', i + 1)) {
    const start = stream.line;
    const line = text.slice(start, i).replace(/\r$/, '');
    stream.line = i + 1;
    if (stream.table) {
      if (line.trim() && stream.table.append(line)) {
        stream.end = end = stream.line;
        continue;
      }
      stream.table = null;
    }
    const header = stream.header;
    stream.header = null;
    const marker = !stream.tag && /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (stream.fence) {
      if (!marker || !marker[1].startsWith(stream.fence) || marker[2].trim()) continue;
      stream.fence = stream.svg = stream.code = null;
    } else if (stream.math) {
      if (line.trim() !== stream.math) continue;
      stream.math = null;
    } else if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      stream.fence = marker[1];
      if (!stream.depth) {
        end = start;
        if (/^svg$/i.test(marker[2].trim())) stream.svg = { start, offset: stream.line };
        else stream.code = { info: marker[2], start: stream.line, offset: stream.line };
      }
      continue;
    } else {
      if (header && /^[ |:-]+$/.test(line) && line.includes('-')) {
        const table = openTable(doc, header.line, line);
        if (table) {
          commit(header.start);
          if (blocks) blocks.append(table.fragment);
          else blocks = table.fragment;
          stream.table = table;
          stream.end = end = stream.line;
          continue;
        }
      }
      const top = !stream.depth && !stream.tag;
      const math = top && mathBoundary(line);
      if (typeof math === 'string') {
        stream.math = math;
        continue;
      }
      if (!math && !scanDetails(stream, line) && !/^(?:[ \t]*| {0,3}#{1,6}(?:[ \t].*)?)$/.test(line)) {
        if (top && !stream.depth && !stream.tag) stream.header = { start, line };
        continue;
      }
    }
    if (!stream.depth && !stream.tag) end = stream.line;
  }
  if (!stream.fence && !stream.math && !stream.table && text.indexOf('>', Math.max(stream.line, from)) !== -1) {
    const last = text.slice(stream.line);
    if (/<\/details\s*>/i.test(last)) {
      const closed = scanDetails(stream, last, true);
      if (closed) {
        stream.header = null;
        end = stream.line += closed;
      }
    }
  }
  // 末行可能正好停在闭围栏上。下一片若续写同一行，就不再是闭围栏。
  // HTML 会启动独立脚本环境，不能像静态代码一样推测闭合；等换行或完整终稿。
  const provisional = stream.svg || (stream.code && !/^html$/i.test(stream.code.info.trim()));
  if (provisional && text.endsWith(stream.fence) && /^ {0,3}(`{3,}|~{3,})$/.test(text.slice(stream.line))) {
    stream.provisional = true;
    stream.svg = stream.code = stream.fence = null;
    end = stream.line = text.length;
  }
  commit(end);
  return blocks;
}

function preview(entry, { text, state, role }) {
  const { contentDiv: body, row, stream } = entry;
  const doc = body.ownerDocument;
  // Local presentation only. The first delta replaces the indicator, not the bubble.
  if (!text && state === 'running') {
    const wait = doc.createElement('span');
    wait.className = 'reply-wait';
    wait.setAttribute('role', 'status');
    const wave = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    wave.setAttribute('class', 'reply-math-wave');
    wave.setAttribute('viewBox', '0 0 42 16');
    wave.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 2; i++) {
      const path = doc.createElementNS(wave.namespaceURI, 'path');
      path.setAttribute('d', 'M21 8C-5 -14 -5 30 21 8S47 30 21 8Z');
      path.setAttribute('pathLength', '100');
      wave.append(path);
    }
    const label = doc.createElement('span');
    label.className = 'reply-wait-label';
    label.textContent = '思考中';
    const elapsed = doc.createElement('time');
    elapsed.className = 'reply-wait-elapsed';
    elapsed.setAttribute('aria-hidden', 'true');
    wait.append(wave, label, elapsed);
    body.replaceChildren(wait);
    entry.stream = null;
    return;
  }
  const append = stream && text.startsWith(row.text) &&
    (!stream.provisional || /^[ \t]*\r?(?:\n|$)/.test(text.slice(stream.end)));
  if (append && stream.provisional && !text.includes('\n', stream.end)) return;
  const from = append ? row.text.length : 0;
  const next = append ? stream : { line: 0, end: 0, depth: 0, tail: doc.createTextNode('') };
  const { end, code: previous } = next;
  next.provisional = false;
  const blocks = advance(next, text, from, doc, role);
  if (!append) {
    entry.stream = next;
    if (blocks) replaceContent(body, blocks, next.table?.table);
    else body.replaceChildren();
  } else if (end !== next.end || previous !== next.code) {
    (next.paragraph ?? next.tail).remove();
    previous?.view?.root.remove();
    next.card?.view.remove();
    next.card = null;
    next.picture?.remove();
    next.picture = null;
    if (blocks?.firstChild) body.append(blocks);
  }
  const { code, svg } = next;
  const html = code && /^html$/i.test(code.info.trim());
  // Parse only the active visual island. Geometric checkpoints bound total
  // reparsing even when the provider emits one character per update.
  const start = html ? code.start : next.end;
  const sandbox = !!html && state === 'running';
  const visual = !code && !svg && state === 'running' &&
    /^\s*<(?:style\b|(?:div|article|section|aside|main|figure)\s[^>]*\bstyle\s*=)/i.test(text.slice(start, start + 512));
  // A late script or canvas invalidates a static draft even between checkpoints.
  const interactive = (sandbox || visual) && (code?.interactive ||
    interactiveHtml.test(text.slice(Math.max(start, from - '<!doctype'.length))));
  if (sandbox && interactive) code.interactive = true;
  if ((sandbox || visual) && !interactive) {
    if (next.card && text.length < next.card.next) return;
    const source = text.slice(start);
    if (source.includes('>')) {
      const view = draftCard(doc, source.replace(/\n(?:`{3,}|~{3,})\s*$/, ''));
      if (view) {
        (next.paragraph ?? next.tail).remove();
        code?.view?.root.remove();
        if (next.card) next.card.view.replaceWith(view);
        else body.append(view);
        next.card = { view, next: text.length + Math.ceil(source.length / 12) };
        return;
      }
    }
  }
  if (next.card) {
    next.card.view.remove();
    next.card = null;
    if (!code) next.tail.data = text.slice(next.end, from);
  }
  if (code) {
    if (!code.view || code.sandbox !== sandbox) {
      code.view?.root.remove();
      code.sandbox = sandbox;
      code.offset = code.start;
      code.view = openCode(doc, code.info, sandbox);
    }
    code.view.append(text.slice(code.offset));
    code.offset = text.length;
    if (!code.view.root.parentNode) body.append(code.view.root);
    return;
  }
  let picture = null;
  if (svg && state === 'running') {
    svg.push ??= svgDrawing(doc);
    picture = svg.push(text.slice(svg.offset));
    svg.offset = text.length;
    if (picture && picture === next.picture) return;
  }
  next.picture?.remove();
  if (picture || next.picture || end !== next.end) next.tail.data = text.slice(next.end, picture ? svg.start : text.length);
  else next.tail.appendData(text.slice(from));
  if (next.end && !next.paragraph) {
    next.paragraph = doc.createElement('p');
    next.paragraph.className = 'stream-tail';
    next.paragraph.append(next.tail);
  }
  const tail = next.paragraph ?? next.tail;
  if (next.tail.length && !tail.parentNode) body.append(tail);
  if (picture && !next.tail.length) tail.remove();
  next.picture = picture;
  if (picture) body.append(picture);
}

// A fresh Blob URL is not a content change. Compare the original code and
// presentation mode, not the generated URL, to keep the animation clock.
function sameBlock(current, next) {
  // Lazy highlighting only changes the presentation of the same source.
  if (current.matches?.('.html-block') && next?.matches?.('.html-block')) {
    return current.lastElementChild.textContent === next.lastElementChild.textContent;
  }
  if (current.matches?.('.svg-block') && next?.matches?.('.svg-block') &&
      current.querySelector('img') && next.querySelector('img')) {
    return current.lastElementChild.isEqualNode(next.lastElementChild);
  }
  return current.isEqualNode(next);
}

// References and loose lists may change earlier blocks. The full document is authoritative.
function replaceContent(body, final, activeTable) {
  let node = body.firstChild;
  if (node?.classList?.contains('message-attachments')) node = node.nextSibling;
  if (node && final.firstChild) restoreControls(body, final);
  // 修订时后续增量行必须写入新表，不能复用仍绑定旧游标的表。
  while (node && final.firstChild !== activeTable && sameBlock(node, final.firstChild)) {
    node = node.nextSibling;
    final.firstChild.remove();
  }
  while (node) {
    const next = node.nextSibling;
    node.remove();
    node = next;
  }
  body.append(final);
}

function paint(entry, row) {
  const { messageItem, row: previous } = entry;
  if (!previous || !sameRowImages(previous.images, row.images)) {
    setMessageImages(messageItem, row.images);
  }
  if (!previous || previous.text !== row.text || rich(previous) !== rich(row) ||
      ((!row.text || entry.stream?.svg || entry.stream?.card || entry.stream?.code?.sandbox) && previous.state !== row.state)) {
    if (row.role === 'user' && !row.text && row.images?.length) {
      const body = entry.contentDiv;
      body.hidden = false;
      replaceContent(body, body.ownerDocument.createDocumentFragment());
      entry.stream = null;
    } else {
      if (row.role === 'user') entry.contentDiv.hidden = false;
      if (rich(row)) {
        const body = entry.contentDiv;
        replaceContent(body, renderContent(body.ownerDocument, row.text, row.role));
        entry.stream = null;
      } else preview(entry, row);
    }
  }
  if (!previous || previous.state !== row.state || previous.activity !== row.activity || previous.failure !== row.failure ||
      (row.activity && !previous.text !== !row.text)) setMessageState(messageItem, row, previous);
  entry.row = row;
}

/** Exclusive row root. The shell owns layout and supplies its scrollport. */
export function mountMessages(root, viewport = root) {
  const entries = [];
  let history;
  const nearEnd = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 60;
  let pinned = true;
  function trackReading() { pinned = nearEnd(); }
  function followEnd() {
    if (pinned) viewport.scrollTop = viewport.scrollHeight;
  }
  // Resizing the composer or loading fonts can reflow the last reply without a snapshot.
  // Use the previous reading intent, not the gap after the resize.
  const layout = new ResizeObserver(followEnd);
  layout.observe(viewport);
  if (root !== viewport) layout.observe(root);
  viewport.addEventListener('scroll', trackReading, { passive: true });

  /** @param {readonly Row[]} rows Immutable history or a complete legacy snapshot.
   *  @param {Row} [draft] Cumulative text of the active reply. */
  function update(rows, draft) {
    if (!root) return;
    let follow;
    function beforeWrite() {
      // Match the original page's near-bottom rule; no layout read on snapshot replay.
      follow ??= nearEnd();
    }

    // SEND reuses its frozen history for the whole revision. Reconcile only
    // the optional last row until a revised snapshot arrives.
    const count = rows.length + Number(!!draft);
    let i = rows === history ? rows.length : 0;
    for (; i < entries.length && i < count; i++) {
      const prior = entries[i].row;
      const next = i < rows.length ? rows[i] : draft;
      if (!sameKey(prior, next)) break;
      if (prior === next || (prior.text === next.text && prior.state === next.state && prior.activity === next.activity &&
          prior.failure === next.failure && sameRowImages(prior.images, next.images))) continue;
      beforeWrite();
      paint(entries[i], next);
    }
    if (i !== entries.length || i !== count) {
      beforeWrite();
      const remaining = new Map();
      for (let j = i; j < entries.length; j++) remaining.set(key(entries[j].row), entries[j]);
      entries.length = i;
      let cursor = i ? entries[i - 1].messageItem.nextSibling : root.firstChild;
      const tail = root.ownerDocument.createDocumentFragment();
      for (; i < count; i++) {
        const row = i < rows.length ? rows[i] : draft;
        const id = remaining.size ? key(row) : null;
        const entry = remaining.get(id) ?? createMessageSkeleton(root.ownerDocument, row);
        remaining.delete(id);
        paint(entry, row);
        if (!cursor) tail.append(entry.messageItem);
        else if (cursor === entry.messageItem) cursor = cursor.nextSibling;
        else root.insertBefore(entry.messageItem, cursor);
        entries.push(entry);
      }
      for (const entry of remaining.values()) {
        disposeMessageMedia(entry.messageItem);
        entry.messageItem.remove();
      }
      if (tail.firstChild) root.append(tail);
    }
    if (history !== rows) history = Object.isFrozen(rows) ? rows : undefined;
    if (follow !== undefined) {
      pinned = follow;
      followEnd();
    }
  }

  function dispose() {
    if (!root) return;
    layout.disconnect();
    viewport.removeEventListener('scroll', trackReading);
    for (const entry of entries) disposeMessageMedia(entry.messageItem);
    root.replaceChildren();
    entries.length = 0;
    history = undefined;
    root = viewport = null;
  }
  return { update, dispose };
}
