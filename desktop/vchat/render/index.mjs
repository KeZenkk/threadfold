import { createMessageSkeleton, setMessageState } from './bubble.mjs';
import { renderContent } from './content.mjs';

/** @typedef {{scope:string, runId:string, role:'user'|'assistant', text:string, state:string}} Row */
const key = row => JSON.stringify([row.scope, row.runId, row.role]);
const sameKey = (a, b) => a.scope === b.scope && a.runId === b.runId && a.role === b.role;
const rich = row => row.role === 'user' || row.state === 'completed';

function paint(entry, row) {
  const { messageItem, contentDiv, row: previous } = entry;
  if (!previous || previous.text !== row.text || rich(previous) !== rich(row)) {
    if (rich(row)) contentDiv.replaceChildren(renderContent(contentDiv.ownerDocument, row.text));
    else contentDiv.textContent = row.text;
  }
  if (!previous || previous.state !== row.state) setMessageState(messageItem, row);
  entry.row = row;
}

/** Exclusive row root. The shell owns layout and supplies its scrollport. */
export function mountMessages(root, viewport = root) {
  let entries = [];

  /** @param {readonly Row[]} rows */
  function update(rows) {
    if (!root) return;
    let follow;
    function beforeWrite() {
      // Match the original page's near-bottom rule; no layout read on snapshot replay.
      follow ??= viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 60;
    }

    // Live text, settling and appending do not require a map of historical keys.
    let i = 0;
    for (; i < entries.length && i < rows.length; i++) {
      const prior = entries[i].row;
      const next = rows[i];
      if (!sameKey(prior, next)) break;
      if (prior.text === next.text && prior.state === next.state) continue;
      beforeWrite();
      paint(entries[i], next);
    }
    if (i !== entries.length || i !== rows.length) {
      beforeWrite();
      const remaining = new Map();
      for (let j = i; j < entries.length; j++) remaining.set(key(entries[j].row), entries[j]);
      entries.length = i;
      let cursor = i ? entries[i - 1].messageItem.nextSibling : root.firstChild;
      const tail = root.ownerDocument.createDocumentFragment();
      for (; i < rows.length; i++) {
        const row = rows[i];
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
    if (follow) viewport.scrollTop = viewport.scrollHeight;
  }

  function dispose() {
    if (!root) return;
    root.replaceChildren();
    entries.length = 0;
    root = viewport = null;
  }
  return { update, dispose };
}
