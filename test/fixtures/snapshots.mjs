// Shared snapshot sequence fixture matching docs/blueprint.md §6.4:
// Same scope: revision=1 pending + live.text='甲'
//   -> same revision omits turns + live.text='甲乙'
//   -> revision=2 completed assistant='甲乙' + live=null
// Plus a delayed stale snapshot from a previous scope switch.

export const SCOPE = 'agent-a/topic-1';
export const OTHER_SCOPE = 'agent-b/topic-2';
export const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
export const RUN_ID = '22222222-2222-4222-8222-222222222222';
export const USER_TEXT = '请接字';
export const FIRST_CHUNK = '甲';
export const SECOND_CHUNK = '乙';
export const FINAL_TEXT = '甲乙';

/**
 * Snapshot frames emitted for the canonical single-turn sequence.
 * Each frame is frozen-safe to clone and feed into projection / DOM / Session tests.
 */
export function createSnapshotSequence(ids = {}) {
  const scope = ids.scope ?? SCOPE;
  const requestId = ids.requestId ?? REQUEST_ID;
  const runId = ids.runId ?? RUN_ID;
  const user = ids.user ?? USER_TEXT;

  return {
    scope,
    requestId,
    runId,
    user,
    steps: [
      {
        label: 'pending-first-chunk',
        knownRevision: 0,
        snapshot: {
          version: 1,
          revision: 1,
          turns: [{ requestId, runId, user, status: 'pending' }],
          live: { runId, seq: 2, phase: 'running', text: FIRST_CHUNK },
        },
      },
      {
        label: 'same-revision-omits-turns',
        knownRevision: 1,
        snapshot: {
          revision: 1,
          live: { runId, seq: 3, phase: 'running', text: FINAL_TEXT },
        },
      },
      {
        label: 'completed-final',
        knownRevision: 1,
        snapshot: {
          version: 1,
          revision: 2,
          turns: [{ requestId, runId, user, status: 'completed', assistant: FINAL_TEXT }],
          live: null,
        },
      },
    ],
    lateSwitch: {
      fromScope: scope,
      toScope: ids.otherScope ?? OTHER_SCOPE,
      staleRevision: 1,
      staleSnapshot: {
        version: 1,
        revision: 1,
        turns: [{ requestId, runId, user, status: 'pending' }],
        live: { runId, seq: 3, phase: 'running', text: FINAL_TEXT },
      },
    },
  };
}

/**
 * Helper matching the SEND -> RENDER row projection contract in docs/blueprint.md §6.4.
 * Kept minimal here so callers can assert canonical expected rows against their own projector.
 */
export function expectedRowsForFinal(ids = {}) {
  const scope = ids.scope ?? SCOPE;
  const runId = ids.runId ?? RUN_ID;
  const user = ids.user ?? USER_TEXT;
  return [
    { scope, runId, role: 'user', text: user, state: 'completed' },
    { scope, runId, role: 'assistant', text: FINAL_TEXT, state: 'completed' },
  ];
}