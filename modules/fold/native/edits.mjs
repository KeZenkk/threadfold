import { isDeepStrictEqual as same } from 'node:util';
import { isReplyText } from '../runtime/history.mjs';
import { toRows } from './project-view.mjs';

const fail = code => { throw Object.assign(Error(code), { code }); };

export function planEdit(turns, identity, expected, next, topic, forDisplay = row => row, desktop = false) {
  const rows = toRows(turns, identity, topic, desktop).map(forDisplay);
  if (!Array.isArray(expected) || !same(expected, rows)) fail('HISTORY_CONFLICT');
  if (!Array.isArray(next) || next.length > rows.length) fail('UNSUPPORTED_EDIT');
  if (same(rows, next)) return null;
  const kept = new Map();
  let at = 0;
  for (const before of rows) {
    const after = next[at];
    if (after?.id !== before.id) continue;
    at++;
    if (!same(after, before)) {
      const { content, updatedAt, ...meta } = after;
      const original = { ...before };
      delete original.content; delete original.updatedAt;
      // The final toRows comparison checks all derived segments including immutable tool calls.
      delete original.assistantSegments; delete meta.assistantSegments;
      if (!same(meta, original) || !isReplyText(content) || (before.role === 'user' && content.length > 16384) ||
          (updatedAt !== undefined && (!Number.isSafeInteger(updatedAt) || updatedAt < 1))) fail('UNSUPPORTED_EDIT');
    }
    kept.set(before.id, after);
  }
  if (at !== next.length) fail('UNSUPPORTED_EDIT');
  const result = [];
  for (const turn of turns) {
    const source = identity(turn);
    const user = kept.get(source.id), answer = kept.get(turn.runId);
    if (!user && !answer) continue;
    const t = { ...turn };
    delete t.failure; // transient session diagnostics are not history fields
    delete t.reasoning; // provider display text belongs to the view, including on edits
    if (!user || user.content !== turn.user) {
      t.sourceHash = source.hash;
      t.user = user?.content ?? '';
      if (!user) { t.userRemoved = true; delete t.images; delete t.files; }
    }
    if (user?.updatedAt !== undefined) t.userUpdatedAt = user.updatedAt;
    else delete t.userUpdatedAt;
    if (answer) {
      if (t.status === 'completed') t.assistant = answer.content;
      // Generated failure diagnostics are not assistant prose.
      else if (answer.content && (t.status !== 'failed' || (t.partial && !t.cards?.length && !t.upstream))) t.partial = answer.content;
      if (answer.updatedAt !== undefined) t.assistantUpdatedAt = answer.updatedAt;
      else delete t.assistantUpdatedAt;
    } else if (t.assistant || t.partial || t.cards || t.status === 'failed') {
      delete t.cards; delete t.toolFailure; delete t.upstream; delete t.retryLog;
      delete t.assistant; delete t.partial; delete t.assistantUpdatedAt; delete t.assistantStamp;
      t.status = 'unanswered';
    }
    result.push(t);
  }
  if (!same(toRows(result, identity, topic, desktop).map(forDisplay), next)) fail('UNSUPPORTED_EDIT');
  return result;
}
