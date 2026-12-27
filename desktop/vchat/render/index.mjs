import { createMessageSkeleton, setMessageState } from './bubble.mjs';
import { renderContent } from './content.mjs';

/** @typedef {{scope:string, runId:string, role:'user'|'assistant', text:string, state:string, failure?:string}} Row */
const key = row => JSON.stringify([row.scope, row.runId, row.role]);
const sameKey = (a, b) => a.scope === b.scope && a.runId === b.runId && a.role === b.role;
const rich = row => row.role === 'user' || row.state === 'completed';

function paint(entry, row) {
  const { messageItem, contentDiv, row: previous } = entry;
  if (!previous || previous.text !== row.text || rich(previous) !== rich(row)) {
    if (rich(row)) contentDiv.replaceChildren(renderContent(contentDiv.ownerDocument, row.text));
    else contentDiv.textContent = row.text;
  }
  if (!previous || previous.state !== row.state || previous.failure !== row.failure) setMessageState(messageItem, row);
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
      if (prior.text === next.text && prior.state === next.state && prior.failure === next.failure) continue;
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
      for (const entry of remaining.values()) entry.messageItem.remove();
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
    root.replaceChildren();
    entries.length = 0;
    history = undefined;
    root = viewport = null;
  }
  return { update, dispose };
}
