import { fauxAssistantMessage } from '@earendil-works/pi-ai';

// Offline profile only. Rebuild Pi messages, never persist SDK envelopes.
export function project({ turns }, runId) {
  const pending = turns.at(-1);
  if (pending?.runId !== runId || pending.status !== 'pending') throw new Error('INVALID_PREFIX');
  const messages = [{ role: 'system', content: 'Threadfold offline demo', timestamp: 0 }];
  const user = (turn, index) => ({ role: 'user', content: turn.user, timestamp: index * 2 + 1 });
  for (const [i, turn] of turns.entries()) {
    if (turn.status !== 'completed') continue;
    messages.push(user(turn, i), { ...fauxAssistantMessage(turn.assistant), timestamp: i * 2 + 2 });
  }
  return { messages, prompt: user(pending, turns.length - 1) };
}
