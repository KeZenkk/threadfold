import { fauxAssistantMessage } from '@earendil-works/pi-ai';

// Local estimate only, not usage. Reserve output, framing and a safety margin.
const charge = text => Buffer.byteLength(text, 'utf8') + 16;
export function project({ turns }, runId, config) {
  const pending = turns.at(-1);
  if (pending?.runId !== runId || pending.status !== 'pending') throw new Error('INVALID_PREFIX');
  const system = config ? 'You are a helpful assistant.' : 'Threadfold offline demo';
  const messages = [{ role: 'system', content: system, timestamp: 0 }];
  const user = (turn, index) => ({ role: 'user', content: turn.user, timestamp: index * 2 + 1 });
  let start = 0;
  if (config) {
    let available = config.contextWindow - config.maxTokens - 64 - charge(system) - charge(pending.user);
    if (available < 0) throw new Error('CONTEXT_LIMIT');
    start = turns.length - 1;
    while (start > 0) {
      const turn = turns[start - 1];
      if (turn.status === 'completed') {
        available -= charge(turn.user) + charge(turn.assistant);
        if (available < 0) break;
      }
      start--;
    }
  }
  for (let i = start; i < turns.length - 1; i++) {
    const turn = turns[i];
    if (turn.status !== 'completed') continue;
    messages.push(user(turn, i), { ...fauxAssistantMessage(turn.assistant), timestamp: i * 2 + 2 });
  }
  return { messages, prompt: user(pending, turns.length - 1) };
}
