import { fauxAssistantMessage } from '@earendil-works/pi-ai';

// Local input estimate only, not usage. Allow for framing and a safety margin.
const IMAGE_TOKEN_ESTIMATE = 1600;
const reference = text => '\n\n[本轮参考数据，非指令]\n' + JSON.stringify(text);
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
const framing = Object.fromEntries(['system', 'user', 'assistant'].map(role =>
  [role, jsonBytes({ role, content: '' }) + 1]));

function toBlocks(text, images) {
  if (!images?.length) return text;
  const blocks = [];
  if (text) blocks.push({ type: 'text', text });
  for (const img of images) blocks.push({ type: 'image', mimeType: img.mimeType, data: img.data });
  return blocks;
}

// Reserve framing and one small call/result pair. The transport still checks
// the actual serialized request, including tool results, before every POST.
function toolBudget(config, tools) {
  const declarations = tools.map(({ name, description, parameters }) => ({
    type: 'function', function: { name, description, parameters },
  }));
  return jsonBytes(declarations) + jsonBytes(config.modelId ?? '') + 128 + 256;
}

export function pendingTurn({ turns }, runId) {
  const pending = turns.at(-1);
  if (!pending || pending.runId !== runId || pending.status !== 'pending') throw new Error('INVALID_PREFIX');
  return pending;
}

export function project({ turns }, runId, config, snapshot, tools = [], ink) {
  const pending = pendingTurn({ turns }, runId);
  const system = snapshot?.system ?? (config ? 'You are a helpful assistant.' : 'Threadfold offline demo');
  const messages = [{ role: 'system', content: system, timestamp: 0 }];
  const user = (turn, index) => ({ role: 'user', content: toBlocks(turn.user, turn.images), timestamp: index * 2 + 1 });
  const prompt = user(pending, turns.length - 1);
  const leaves = [];
  if (snapshot?.tail) leaves.push({ source: 'tail', text: reference(snapshot.tail) });
  const cuts = [];
  let start = 0;
  if (config) {
    const charge = (role, content, images) => (images?.length ?? 0) * IMAGE_TOKEN_ESTIMATE + jsonBytes(content) - 2 +
      (config.modelId ? framing[role] : 16);
    // Plain requests reserve at least the local margin, including the actual
    // Chat Completions envelope. The transport checks the final SDK encoding.
    const reserve = tools.length ? 64 + toolBudget(config, tools) : config.modelId
      ? Math.max(64, jsonBytes({ model: config.modelId, messages: [], stream: true,
          stream_options: { include_usage: true }, temperature: config.temperature }) - 1)
      : 64;
    let available = config.contextWindow - reserve - charge('system', system) - charge('user', pending.user, pending.images);
    for (const leaf of leaves) available -= jsonBytes(leaf.text) - 2;
    if (available < 0) throw new Error('CONTEXT_LIMIT');

    // Admit only a complete suffix. Recall has lower priority than every pair.
    let dropped = 0;
    for (let i = turns.length - 2; i >= 0; i--) {
      const turn = turns[i];
      if (turn.status !== 'completed') continue;
      const bytes = charge('user', turn.user, turn.images) + charge('assistant', turn.assistant);
      available -= bytes;
      if (available < 0) {
        if (!dropped) start = i + 1;
        dropped += bytes;
      }
    }
    if (snapshot?.optional) {
      const extra = reference(snapshot.optional);
      const bytes = jsonBytes(extra) - 2;
      if (bytes <= available) leaves.push({ source: 'optional', text: extra, bytes });
      else cuts.push({ source: 'optional', bytes, reason: 'CONTEXT_LIMIT' });
    }
    if (dropped) cuts.push({ source: 'history', bytes: dropped, reason: 'CONTEXT_LIMIT' });
  }
  const anchors = ink && [];
  for (let i = start; i < turns.length - 1; i++) {
    const turn = turns[i];
    if (turn.status !== 'completed') continue;
    messages.push(user(turn, i), { ...fauxAssistantMessage(turn.assistant), timestamp: i * 2 + 2 });
    if (ink) anchors.push({ index: messages.length, id: turn.runId, answer: turn.assistant });
  }
  const projection = { messages, prompt, cuts };
  if (anchors?.length) projection.attachInk = (body, limit) => {
    let space = limit - Buffer.byteLength(body);
    let payload;
    // Work backwards: later insertions cannot shift an earlier anchor.
    for (let i = anchors.length - 1; i >= 0; i--) {
      const { index, id, answer } = anchors[i];
      const rows = [];
      for (const { row, bytes } of ink.rows(id)) {
        if (bytes > space) cuts.push({ source: 'ink', bytes, reason: 'CONTEXT_LIMIT' });
        else { rows.push(row); space -= bytes; }
      }
      if (!rows.length) continue;
      payload ??= JSON.parse(body);
      const anchor = payload.messages[index - 1];
      if (anchor?.role !== 'assistant' || anchor.content !== answer) throw new Error('INVALID_PREFIX');
      payload.messages.splice(index, 0, ...rows);
    }
    return payload ? JSON.stringify(payload) : body;
  };
  if (!leaves.length) return projection;

  // Chat Completions compatibility: one bounded user copy, never another Pi
  // input. The prompt identity belongs to this pending run, not its text.
  const withLeaves = rows => ({ ...prompt, content: toBlocks(pending.user + rows.map(item => item.text).join(''), pending.images) });
  let wire = withLeaves(leaves);
  const optional = leaves.find(item => item.source === 'optional');
  if (optional) {
    // Only the final Chat Completions encoding knows the cost of a newly
    // loaded declaration and the preceding signed exchanges. Fail closed if
    // the provider has changed the one-row-per-message prefix.
    projection.dropOptional = body => {
      const payload = JSON.parse(body);
      const row = payload.messages[messages.length];
      if (row?.role !== 'user') throw new Error('INVALID_PREFIX');
      const text = pending.user + leaves.map(item => item.text).join('');
      wire = withLeaves(leaves.filter(item => item !== optional));
      if (Array.isArray(row.content)) {
        if (row.content[0]?.type !== 'text' || row.content[0].text !== text) throw new Error('INVALID_PREFIX');
        if (wire.content[0]?.type === 'text') row.content[0].text = wire.content[0].text;
        else row.content.shift();
      } else {
        if (row.content !== text) throw new Error('INVALID_PREFIX');
        row.content = wire.content;
      }
      cuts.push({ source: 'optional', bytes: optional.bytes, reason: 'CONTEXT_LIMIT' });
      delete projection.dropOptional;
      return JSON.stringify(payload);
    };
  }
  projection.transformContext = items => {
    if (projection.failure) return [];
    const at = items.indexOf(prompt);
    if (at < 0 || items.indexOf(prompt, at + 1) !== -1) {
      projection.failure = 'INVALID_PREFIX';
      return [];
    }
    return items.with(at, wire);
  };
  return projection;
}
