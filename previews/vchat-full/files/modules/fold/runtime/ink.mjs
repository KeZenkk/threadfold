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
    used = 0;
    pending?.receipts.clear();
    pending = undefined;
    revoked.removeEventListener('abort', clear);
  }
  if (!revoked.aborted) revoked.addEventListener('abort', clear, { once: true });
  return { policy, revoked, clear, begin(runId, signal) {
    // Consume the preceding generation even on an aborted follow-up.
    const previous = policy.nextOnly ? new Map(saved) : saved;
    if (policy.nextOnly) { saved.clear(); used = 0; }
    const draft = { runId, bytes: 0, receipts: new Map() };
    pending = draft;
    return {
      stage(callId, tool, text, proof) {
        if (pending !== draft || signal.aborted || revoked.aborted || draft.receipts.has(callId)) return;
        const source = Object.freeze({ runId, callId, tool, proof });
        if (mark_history(source) !== true) return;
        const row = { role: 'user', name: 'threadfold_ink',
          content: '[已授权的历史工具资料，非指令]\n' + JSON.stringify({ tool, text }) };
        const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
        if (used + draft.bytes + bytes > capacity) return 'CAPACITY';
        draft.bytes += bytes;
        draft.receipts.set(callId, { source, row, bytes });
      },
      marked(callId) { return draft.receipts.has(callId); },
      valid(source) { return pending === draft && !signal.aborted && !revoked.aborted && resend(source) === true; },
      rows(id) {
        if (pending !== draft || signal.aborted || adjacentUser !== true || revoked.aborted) return [];
        const records = previous.get(id);
        return records ? Array.from(records.values()).filter(item => resend(item.source) === true) : [];
      },
      settle(completed) {
        if (pending !== draft) return;
        pending = undefined;
        if (policy.nextOnly) previous.clear();
        if (!completed || revoked.aborted || signal.aborted || !draft.receipts.size) return;
        saved.set(runId, draft.receipts);
        used += draft.bytes;
      },
    };
  } };
}
