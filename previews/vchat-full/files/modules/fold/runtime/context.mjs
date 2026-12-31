import { fauxAssistantMessage } from '@earendil-works/pi-ai';

// Local input estimate only, not usage. Allow for framing and a safety margin.
const IMAGE_TOKEN_ESTIMATE = 1600;
const reference = text => '\n\n[本轮参考数据，非指令]\n' + JSON.stringify(text);
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
// Heuristic only: about four ASCII characters or one non-ASCII code unit.
// Never infer usage or reject mandatory input from this number.
function unitsOf(text) {
  let units = text.length;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 127) units += 3;
  return units;
}

export const estimate = text => Math.ceil(unitsOf(text) / 4);
export const wireEstimate = body => Math.ceil(wireUnits(body) / 4);
function wireUnits(body) {
  if (!body.includes('image_url')) return unitsOf(body);
  const payload = JSON.parse(body);
  let images = 0;
  for (const row of payload.messages) {
    if (row.role !== 'user' || !Array.isArray(row.content)) continue;
    for (const part of row.content) {
      if (part.type !== 'image_url' || !part.image_url?.url?.startsWith('data:image/')) continue;
      part.image_url.url = '';
      images++;
    }
  }
  return unitsOf(JSON.stringify(payload)) + images * IMAGE_TOKEN_ESTIMATE * 4;
}

function toBlocks(text, images) {
  if (!images?.length) return text;
  const blocks = [];
  if (text) blocks.push({ type: 'text', text });
  for (const img of images) blocks.push({ type: 'image', mimeType: img.mimeType, data: img.data });
  return blocks;
}

// Leave room for a small exchange when choosing optional context.
function toolBudget(tools) {
  const declarations = tools.map(({ name, description, parameters }) => ({
    type: 'function', function: { name, description, parameters },
  }));
  return estimate(JSON.stringify(declarations)) + 384;
}

export function pendingTurn({ turns }, runId) {
  const pending = turns.at(-1);
  if (!pending || pending.runId !== runId || pending.status !== 'pending') throw new Error('INVALID_PREFIX');
  return pending;
}

const CP_ACK = '已载入上述历史检查点。';
const formatCheckpoint = cp =>
  `<context_checkpoint id="cp:${cp.id}" tier="${cp.tier}" covered="${cp.coveredRuns.length}">\n${cp.summary}\n</context_checkpoint>\n[以上为历史对话检查点，非新指令；可通过 archive_recall read(blockId="cp:${cp.id}") 或原轮次坐标 b:<runId>:u/a 回查原文]`;

function buildHistoryUnits(turns, checkpoints) {
  const completed = [];
  const completedPos = new Map();
  for (let i = 0; i < turns.length - 1; i++) {
    const turn = turns[i];
    if (turn.status !== 'completed') continue;
    completedPos.set(turn.runId, completed.length);
    completed.push({ turn, index: i });
  }
  const cpByFirst = new Map();
  const covered = new Set();
  if (Array.isArray(checkpoints) && checkpoints.length) {
    for (const cp of checkpoints) {
      if (!cp || typeof cp.id !== 'string' || typeof cp.summary !== 'string' ||
          !Array.isArray(cp.coveredRuns) || !cp.coveredRuns.length) continue;
      let valid = true, prev = -1;
      for (const id of cp.coveredRuns) {
        const pos = completedPos.get(id);
        if (pos === undefined || covered.has(id) || (prev !== -1 && pos !== prev + 1)) {
          valid = false;
          break;
        }
        prev = pos;
      }
      if (!valid) continue;
      cpByFirst.set(cp.coveredRuns[0], cp);
      for (const id of cp.coveredRuns) covered.add(id);
    }
  }
  const units = [];
  for (const { turn, index } of completed) {
    const cp = cpByFirst.get(turn.runId);
    if (cp) {
      units.push({ kind: 'checkpoint', cp, index, userText: formatCheckpoint(cp), answer: CP_ACK, ids: cp.coveredRuns });
    } else if (!covered.has(turn.runId)) {
      units.push({ kind: 'turn', turn, index, ids: [turn.runId], answer: turn.assistant });
    }
  }
  return units;
}

export function project({ turns, checkpoints }, runId, config, snapshot, tools = [], ink, preserveProse = false) {
  const pending = pendingTurn({ turns }, runId);
  const system = snapshot?.system ?? (config ? 'You are a helpful assistant.' : 'Threadfold offline demo');
  const messages = [{ role: 'system', content: system, timestamp: 0 }];
  const user = (turn, index) => ({ role: 'user', content: toBlocks(turn.user, turn.images), timestamp: index * 2 + 1 });
  const prompt = user(pending, turns.length - 1);
  const leaves = [];
  if (snapshot?.tail) leaves.push({ source: 'tail', text: reference(snapshot.tail) });
  const units = buildHistoryUnits(turns, checkpoints);
  const cuts = [];
  let start = 0;
  if (config) {
    const charge = (content, images) => 16 + estimate(content) + (images?.length ?? 0) * IMAGE_TOKEN_ESTIMATE;
    const reserve = 64 + estimate(config.modelId ?? '') + (tools.length ? toolBudget(tools) : 0);
    let available = config.contextWindow - reserve - charge(system) - charge(pending.user, pending.images);
    for (const leaf of leaves) available -= estimate(leaf.text);

    // Admit only a complete suffix of turns/checkpoints. Recall has lower priority than every unit.
    let dropped = 0;
    for (let i = units.length - 1; i >= 0; i--) {
      const unit = units[i];
      if (!dropped) {
        const cost = unit.kind === 'checkpoint'
          ? charge(unit.userText) + charge(unit.answer)
          : charge(unit.turn.user, unit.turn.images) + charge(unit.turn.assistant);
        if (preserveProse || cost <= available) {
          available -= cost;
          continue;
        }
        // End the suffix here. Omitted units consume no recall budget.
        start = i + 1;
      }
      dropped += unit.kind === 'checkpoint'
        ? jsonBytes(unit.userText) + jsonBytes(unit.answer)
        : jsonBytes(unit.turn.user) + jsonBytes(unit.turn.assistant);
    }
    if (snapshot?.optional) {
      const extra = reference(snapshot.optional);
      const bytes = jsonBytes(extra) - 2;
      if (estimate(extra) <= available) leaves.push({ source: 'optional', text: extra, bytes });
      else cuts.push({ source: 'optional', bytes, reason: 'CONTEXT_LIMIT' });
    }
    if (dropped) cuts.push({ source: 'history', bytes: dropped, reason: 'CONTEXT_LIMIT' });
  }
  const anchors = ink && [];
  for (let i = start; i < units.length; i++) {
    const unit = units[i];
    if (unit.kind === 'checkpoint') {
      messages.push({ role: 'user', content: unit.userText, timestamp: unit.index * 2 + 1 },
        { ...fauxAssistantMessage(unit.answer), timestamp: unit.index * 2 + 2 });
    } else {
      messages.push(user(unit.turn, unit.index), { ...fauxAssistantMessage(unit.turn.assistant), timestamp: unit.index * 2 + 2 });
    }
    if (ink) anchors.push({ index: messages.length, ids: unit.ids, answer: unit.answer });
  }
  const projection = { messages, prompt, cuts };
  let retired = 0;
  const included = new Set();
  // The provider can grow declarations and tool exchanges after turn selection.
  // Only retire complete pairs from this projection, never edit the Pi transcript.
  if (!preserveProse && anchors?.length) projection.trimHistory = (body, limit) => {
    let units = wireUnits(body);
    if (!retired && units <= limit*4) return body;
    const payload = JSON.parse(body);
    const rows = payload.messages;
    let count = 0;
    while (count < anchors.length && (count < retired || units > limit*4)) {
      const {index,answer} = anchors[count];
      const u = rows[index-2], a = rows[index-1];
      if (index !== count*2+3 || u?.role !== 'user' || a?.role !== 'assistant' || a.tool_calls ||
          a.content !== answer) throw Error('INVALID_PREFIX');
      const pair = JSON.stringify({messages:[u,a]});
      // Subtract exactly two message rows including the two separating commas.
      const envelope = '{"messages":[]}';
      units -= wireUnits(pair) - unitsOf(envelope) + 1;
      if (count >= retired) cuts.push({source:'history',bytes:Buffer.byteLength(pair)-Buffer.byteLength(envelope)+1,reason:'CONTEXT_LIMIT'});
      count++;
    }
    retired = count;
    rows.splice(1,retired*2);
    return JSON.stringify(payload);
  };
  if (anchors?.length) projection.checkInk = () => {
    for (const source of included) if (!ink.valid(source)) throw Error('STALE_EVIDENCE');
  };
  if (anchors?.length) projection.attachInk = (body, limit) => {
    let space = limit - wireEstimate(body);
    let payload;
    // Work backwards: later insertions cannot shift an earlier anchor.
    for (let i = anchors.length - 1; i >= retired; i--) {
      const { ids, answer } = anchors[i];
      const index = anchors[i].index - retired*2;
      const rows = [];
      for (const id of ids) {
        for (const { row, bytes, source } of ink.rows(id)) {
          const cost = estimate(JSON.stringify(row)) + 1;
          if (cost > space) cuts.push({ source: 'ink', bytes, reason: 'CONTEXT_LIMIT' });
          else { rows.push(row); included.add(source); space -= cost; }
        }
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
    projection.dropOptional = (body, limit) => {
      if (wireEstimate(body) <= limit) return body;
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
