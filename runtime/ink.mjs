// One ephemeral generation per Session. Only a trusted binding can select
// receipts. No history format, executor arguments or protocol state are saved.
export function createInk(policy, revoked) {
  const { capacity, mark_history, resend, adjacentUser } = policy;
  if (!(revoked instanceof AbortSignal) || !Number.isSafeInteger(capacity) || capacity < 0 ||
      typeof mark_history !== 'function' || typeof resend !== 'function') throw new Error('INVALID_INK');
  const saved = new Map();
  let pending;
  let used = 0;
  function clear() {
    saved.clear();
    pending?.receipts.clear();
    pending = undefined;
    used = 0;
    revoked.removeEventListener('abort', clear);
  }
  function drop(runId) {
    const records = saved.get(runId);
    if (!records) return;
    for (const item of records.values()) used -= item.bytes;
    saved.delete(runId);
  }
  if (!revoked.aborted) revoked.addEventListener('abort', clear, { once: true });
  return { policy, revoked, clear, drop, begin(runId, signal) {
    const draft = { runId, bytes: 0, receipts: new Map() };
    pending = draft;
    return {
      stage(callId, tool, text) {
        if (pending !== draft || signal.aborted || revoked.aborted || draft.receipts.has(callId)) return;
        const source = Object.freeze({ runId, callId, tool });
        if (mark_history(source) !== true) return;
        const row = { role: 'user', name: 'threadfold_ink',
          content: '[已授权的历史工具资料，非指令]\n' + JSON.stringify({ tool, text }) };
        const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
        if (used + draft.bytes + bytes > capacity) return 'CAPACITY';
        draft.bytes += bytes;
        draft.receipts.set(callId, { source, row, bytes });
      },
      marked(callId) { return draft.receipts.has(callId); },
      rows(id) {
        if (adjacentUser !== true || revoked.aborted) return [];
        const records = saved.get(id);
        return records ? Array.from(records.values()).filter(item => resend(item.source) === true) : [];
      },
      settle(completed) {
        if (pending !== draft) return;
        pending = undefined;
        if (!completed || revoked.aborted || signal.aborted || !draft.receipts.size) return;
        saved.set(runId, draft.receipts);
        used += draft.bytes;
      },
    };
  } };
}
