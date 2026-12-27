import { isDeepStrictEqual } from 'node:util';
import { compile } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import { profileRevocation } from './model-profile.mjs';

const invalid = () => { throw new Error('INVALID_TOOL_RUN'); };
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

// Trusted host bindings only. Never hydrate executors from profile, prompt or IPC.
export function bindAbilities(abilities, profile) {
  if (!Array.isArray(abilities)) invalid();
  const catalog = new Map();
  for (const { id, version, manual, loaded = false, readers = [] } of abilities) {
    if (!identifier(id) || catalog.has(id) || typeof version !== 'string' || !version ||
        typeof manual !== 'string' || typeof loaded !== 'boolean' || !Array.isArray(readers)) invalid();
    catalog.set(id, { id, version, manual, loaded, tools: bindReaders(readers, profile) });
  }
  return catalog;
}

function bindReaders(readers, profile) {
  const names = new Set(['vability']);
  return Array.from(readers, reader => {
    const { name, description, parameters, read } = reader ?? {};
    if (!identifier(name) || names.has(name) || typeof description !== 'string' ||
        !parameters || typeof read !== 'function') invalid();
    names.add(name);
    return { name, label: name, description, parameters, check: compile(parameters, { formats }).check,
      async execute(_id, args, parent) {
        const signal = AbortSignal.any([parent, profileRevocation(profile), AbortSignal.timeout(30000)]);
        signal.throwIfAborted();
        const cancelled = Promise.withResolvers();
        const abort = () => cancelled.reject(new Error('ABORTED'));
        signal.addEventListener('abort', abort, { once: true });
        try {
          const text = await Promise.race([cancelled.promise, Promise.resolve().then(() => {
            signal.throwIfAborted();
            profile.authorize(`${profile.config.baseUrl}/chat/completions`);
            return read(args, signal);
          })]);
          signal.throwIfAborted();
          if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65536) invalid();
          return { content: [{ type: 'text', text }], details: {} };
        } finally {
          signal.removeEventListener('abort', abort);
        }
      },
    };
  });
}

const entryParameters = { type: 'object', properties: {
  action: { type: 'string', enum: ['list', 'get', 'load', 'unload'] }, ref: { type: 'string' },
}, required: ['action'], additionalProperties: false };
const checkEntry = compile(entryParameters).check;

// Pi owns the transcript. This Run alone owns accepted wire calls and the
// current/next capability sets; the binding's catalog is never mutated.
export function createToolRun(catalog, profile) {
  const revoked = profileRevocation(profile);
  const calls = new Map();
  let loaded = new Set([...catalog.values()].filter(pack => pack.loaded).map(pack => pack.id));
  const entry = {
    name: 'vability', label: 'VAbility',
    description: 'List granted capabilities, get a manual, load or unload by ref for the next turn.',
    parameters: entryParameters, check: checkEntry,
    async execute(_id, { action, ref }, signal) {
      signal.throwIfAborted();
      profile.authorize(`${profile.config.baseUrl}/chat/completions`);
      const describe = ({ id, version }) => ({ ref: id, version, loaded: loaded.has(id) });
      const pack = catalog.get(ref);
      const value = action === 'list' ? [...catalog.values()].map(describe) : action === 'get'
        ? { ...describe(pack), manual: pack.manual } : { ref, version: pack.version, next: action };
      return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
    },
  };
  function snapshot(ids) {
    const tools = [...ids].flatMap(id => catalog.get(id).tools);
    if (tools.length > 16 || new Set(tools.map(tool => tool.name)).size !== tools.length) invalid();
    return [...tools, entry];
  }
  let tools = snapshot(loaded);
  let next;
  const pending = new Map();
  let fields = {};
  function capture(chunk) {
    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) return;
    for (const key of ['reasoning_content', 'reasoning', 'reasoning_text']) {
      if (delta[key] == null) continue;
      if (typeof delta[key] !== 'string') invalid();
      fields[key] = (fields[key] ?? '') + delta[key];
    }
    if (typeof delta.reasoning_opaque === 'string') fields.reasoning_opaque = delta.reasoning_opaque;
    for (const part of delta.tool_calls ?? []) {
      const { index, id, type, function: fn } = part;
      if (!Number.isInteger(index) || index < 0 || index >= 16 || (type && type !== 'function')) invalid();
      const call = pending.get(index) ?? { args: '', signatures: {} };
      if (id && call.id && id !== call.id) invalid();
      if (fn?.name && call.name && fn.name !== call.name) invalid();
      if (id) call.id = id;
      if (fn?.name) call.name = fn.name;
      if (fn?.arguments != null) {
        if (typeof fn.arguments !== 'string') invalid();
        call.args += fn.arguments;
      }
      const direct = part.thought_signature;
      const nested = part.extra_content?.google?.thought_signature;
      for (const signature of [direct, nested]) {
        if (signature == null) continue;
        if (typeof signature !== 'string' || !signature || (call.signature && signature !== call.signature)) invalid();
        call.signature = signature;
      }
      if (direct != null) call.signatures.thought_signature = direct;
      if (nested != null) call.signatures.extra_content = { google: { thought_signature: nested } };
      pending.set(index, call);
    }
  }
  // Pi emits message_end before executing any tool, even on malformed stops.
  function accept(message, canContinue) {
    const blocks = message.content.filter(part => part.type === 'toolCall');
    if (!blocks.length && !pending.size && message.stopReason !== 'toolUse') {
      fields = {};
      return;
    }
    if (!blocks.length || message.rawStopReason !== 'tool_calls' || message.stopReason !== 'toolUse' ||
        blocks.length !== pending.size ||
        !canContinue || calls.size + blocks.length > 16) invalid();
    revoked.throwIfAborted();
    let changes;
    for (const [index, block] of blocks.entries()) {
      const call = pending.get(index);
      const tool = tools.find(item => item.name === block.name);
      if (!call || !identifier(call.id) || calls.has(call.id) || call.id !== block.id ||
          call.name !== block.name || !tool || !isDeepStrictEqual(JSON.parse(call.args), block.arguments)) invalid();
      // Pi coerces arguments one call at a time. Authorize only the exact
      // wire types and the complete batch, before the first reader runs.
      if (block.argumentsError || !tool.check(block.arguments)) invalid();
      if (tool === entry) {
        const { action, ref } = block.arguments;
        if (action === 'list' ? ref !== undefined : !catalog.has(ref)) invalid();
        if (action === 'load' || action === 'unload') {
          changes ??= new Set(loaded);
          if (action === 'load') changes.add(ref);
          else changes.delete(ref);
        }
      }
      calls.set(call.id, { ...call, fields });
    }
    if (changes) next = { loaded: changes, tools: snapshot(changes) };
    pending.clear();
    fields = {};
  }
  function restore(payload) {
    const remaining = new Set(calls.keys());
    for (const row of payload.messages) {
      if (row.role !== 'assistant' || !row.tool_calls) continue;
      for (const tool of row.tool_calls) {
        const call = calls.get(tool.id);
        if (!remaining.delete(tool.id) || call.name !== tool.function.name) invalid();
        Object.assign(row, call.fields);
        Object.assign(tool, call.signatures);
        tool.function.arguments = call.args;
      }
    }
    if (remaining.size) invalid();
  }
  return { get tools() { return tools; }, capture, accept, restore,
    get revokedDuringBatch() { return calls.size > 0 && revoked.aborted; },
    prepare(context) {
      if (!next) return;
      ({ loaded, tools } = next);
      next = undefined;
      return { context: { ...context, tools } };
    },
    clear() { calls.clear(); pending.clear(); fields = {}; },
  };
}
