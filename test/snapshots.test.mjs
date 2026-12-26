import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openHistory } from '../runtime/history.mjs';
import { createSession } from '../runtime/session.mjs';
import {
  SCOPE,
  OTHER_SCOPE,
  USER_TEXT,
  FIRST_CHUNK,
  SECOND_CHUNK,
  FINAL_TEXT,
  createSnapshotSequence,
  expectedRowsForFinal,
} from './fixtures/snapshots.mjs';

async function openTopic(t, name, execute) {
  const root = await fs.mkdtemp(join(tmpdir(), `fold-snap-${name}-`));
  const dir = join(root, 'topic');
  const history = await openHistory(dir, fs);
  const events = [];
  const session = createSession(history, e => events.push(e), execute, 5000);
  t.after(async () => {
    await session.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const idle = () => t.waitFor(
    () => assert.equal(session.snapshot().live, null),
    { timeout: 4000, interval: 5 },
  );
  return { session, events, idle };
}

test('real Session matches canonical snapshot sequence: 甲 -> 甲乙 (omitted turns) -> completed 甲乙', async t => {
  const stepOne = Promise.withResolvers();
  const stepTwo = Promise.withResolvers();
  const { session, events, idle } = await openTopic(t, 'canonical', async ({ delta }) => {
    delta(FIRST_CHUNK);
    await stepOne.promise;
    delta(SECOND_CHUNK);
    await stepTwo.promise;
    return FINAL_TEXT;
  });

  const requestId = randomUUID();
  const ack = await session.send({ requestId, user: USER_TEXT, revision: 0 });
  assert.equal(ack.revision, 1);
  assert.equal(ack.status, 'pending');

  const expected = createSnapshotSequence({ scope: SCOPE, requestId, runId: ack.runId, user: USER_TEXT });

  // Step 1: knownRevision=0 returns full turns with pending + live.text='甲'.
  await t.waitFor(() => assert.equal(session.snapshot(0).live?.text, FIRST_CHUNK), { timeout: 2000, interval: 5 });
  const snap1 = session.snapshot(0);
  assert.deepEqual(snap1, expected.steps[0].snapshot);
  assert.equal(snap1.turns.length, 1);
  assert.equal(Object.hasOwn(snap1.turns[0], 'assistant'), false);

  // Step 2: knownRevision=1 omits turns and advances live.text to '甲乙'.
  stepOne.resolve();
  await t.waitFor(() => assert.equal(session.snapshot(1).live?.text, FINAL_TEXT), { timeout: 2000, interval: 5 });
  const snap2 = session.snapshot(1);
  assert.equal(Object.hasOwn(snap2, 'turns'), false);
  assert.deepEqual(snap2, expected.steps[1].snapshot);

  // Step 3: after settlement, knownRevision=1 returns revision=2, completed='甲乙', live=null.
  stepTwo.resolve();
  await idle();
  const snap3 = session.snapshot(1);
  assert.deepEqual(snap3, expected.steps[2].snapshot);
  assert.equal(snap3.turns.length, 1);
  assert.equal(snap3.turns[0].assistant, FINAL_TEXT);
  assert.equal(snap3.live, null);

  // Ensure monotonic event sequence and single settled terminal event.
  assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
  assert.equal(events.filter(e => e.type === 'settled').length, 1);
  assert.equal(events.at(-1).type, 'settled');

  // Verify final snapshot projects cleanly to one user row + one assistant row (no '甲甲乙' duplication).
  const rows = [
    { scope: SCOPE, runId: snap3.turns[0].runId, role: 'user', text: snap3.turns[0].user, state: snap3.turns[0].status },
    { scope: SCOPE, runId: snap3.turns[0].runId, role: 'assistant', text: snap3.turns[0].assistant, state: snap3.turns[0].status },
  ];
  assert.deepEqual(rows, expectedRowsForFinal({ scope: SCOPE, runId: ack.runId, user: USER_TEXT }));
});

test('late snapshot from previous scope after page switch is isolated and ignored by active scope', async t => {
  const gateA = Promise.withResolvers();
  const gateB = Promise.withResolvers();

  const topicA = await openTopic(t, 'scope-a', async ({ delta }) => {
    delta(FIRST_CHUNK);
    await gateA.promise;
    delta(SECOND_CHUNK);
    return FINAL_TEXT;
  });
  const topicB = await openTopic(t, 'scope-b', async ({ delta }) => {
    delta('乙');
    await gateB.promise;
    return '乙丙';
  });

  const sessions = new Map([
    [SCOPE, topicA.session],
    [OTHER_SCOPE, topicB.session],
  ]);

  const reqA = randomUUID();
  const ackA = await topicA.session.send({ requestId: reqA, user: USER_TEXT, revision: 0 });
  await t.waitFor(() => assert.equal(topicA.session.snapshot(0).live?.text, FIRST_CHUNK), { timeout: 2000, interval: 5 });

  // Simulate async snapshot request issued while viewing SCOPE, resolving after switching to OTHER_SCOPE.
  let activeScope = SCOPE;
  let activeToken = 1;
  const viewState = { scope: activeScope, snapshot: null, rejectedLate: 0 };

  function applySnapshot(scope, token, snap) {
    if (scope !== activeScope || token !== activeToken) {
      viewState.rejectedLate += 1;
      return false;
    }
    viewState.scope = scope;
    viewState.snapshot = snap;
    return true;
  }

  const inflightScope = activeScope;
  const inflightToken = activeToken;
  const delayedResponse = Promise.withResolvers();

  // Switch page to OTHER_SCOPE and load its own snapshot.
  activeScope = OTHER_SCOPE;
  activeToken += 1;
  const reqB = randomUUID();
  const ackB = await topicB.session.send({ requestId: reqB, user: '换页后', revision: 0 });
  await t.waitFor(() => assert.equal(topicB.session.snapshot(0).live?.text, '乙'), { timeout: 2000, interval: 5 });
  assert.equal(applySnapshot(OTHER_SCOPE, activeToken, sessions.get(OTHER_SCOPE).snapshot(0)), true);

  // Now topicA finishes and the stale in-flight snapshot arrives late.
  gateA.resolve();
  await topicA.idle();
  delayedResponse.resolve(sessions.get(inflightScope).snapshot(1));
  const lateSnap = await delayedResponse.promise;

  // Guard rejects late snapshot; active view remains OTHER_SCOPE untouched.
  assert.equal(applySnapshot(inflightScope, inflightToken, lateSnap), false);
  assert.equal(viewState.rejectedLate, 1);
  assert.equal(viewState.scope, OTHER_SCOPE);
  assert.equal(viewState.snapshot.turns[0].runId, ackB.runId);
  assert.equal(viewState.snapshot.live.text, '乙');
  assert.notEqual(viewState.snapshot.turns[0].runId, ackA.runId);

  // Real Session isolation: topicB completes cleanly without any text from topicA.
  gateB.resolve();
  await topicB.idle();
  const finalB = topicB.session.snapshot(1);
  assert.equal(finalB.revision, 2);
  assert.equal(finalB.turns.length, 1);
  assert.equal(finalB.turns[0].assistant, '乙丙');
  assert.equal(finalB.live, null);

  const finalA = topicA.session.snapshot(1);
  assert.equal(finalA.revision, 2);
  assert.equal(finalA.turns.length, 1);
  assert.equal(finalA.turns[0].assistant, FINAL_TEXT);
  assert.equal(finalA.live, null);
});