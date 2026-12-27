import { isDeepStrictEqual } from 'node:util';

const invalid = () => { throw new Error('INVALID_TOOL_RUN'); };
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

// Trusted host bindings only. Never hydrate executors from profile, prompt or IPC.
export function bindReaders(readers, profile) {
  if (!Array.isArray(readers) || readers.length > 16) invalid();
  const names = new Set();
  return Array.from(readers, reader => {
    const { name, description, parameters, read } = reader ?? {};
    if (!identifier(name) || names.has(name) || typeof description !== 'string' ||
        !parameters || typeof read !== 'function') invalid();
    names.add(name);
    return { name, label: name, description, parameters,
      async execute(_id, args, parent) {
        const signal = AbortSignal.any([parent, AbortSignal.timeout(30000)]);
        signal.throwIfAborted();
        profile.authorize(`${profile.config.baseUrl}/chat/completions`);
        const cancelled = Promise.withResolvers();
        const abort = () => cancelled.reject(new Error('ABORTED'));
        signal.addEventListener('abort', abort, { once: true });
        try {
          const text = await Promise.race([cancelled.promise, Promise.resolve().then(() => {
            signal.throwIfAborted();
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

// Pi owns the transcript and schema validation. Capture only wire data which
// its normalisation can change or drop. This closure lives for ONE invocation.
export function createToolRun(tools) {
  const calls = new Map();
  const pending = new Map();
  let fields = {};
  let batches = 0;
  let finish;
  function capture(chunk) {
    if (chunk.choices?.length > 1) invalid();
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason != null) finish = choice.finish_reason;
    const delta = choice?.delta;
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
      if (part.thought_signature != null) call.signatures.thought_signature = part.thought_signature;
      const signature = part.extra_content?.google?.thought_signature;
      if (signature != null) call.signatures.extra_content = { google: { thought_signature: signature } };
      pending.set(index, call);
    }
  }
  // Pi emits message_end before executing any tool, even on malformed stops.
  function accept(message) {
    const blocks = message.content.filter(part => part.type === 'toolCall');
    if (!blocks.length && !pending.size) return;
    if (finish !== 'tool_calls' || message.stopReason !== 'toolUse' || blocks.length !== pending.size ||
        batches >= 8 || calls.size + blocks.length > 16) invalid();
    for (const [index, block] of blocks.entries()) {
      const call = pending.get(index);
      if (!call || !identifier(call.id) || calls.has(call.id) || call.id !== block.id ||
          call.name !== block.name || !tools.some(tool => tool.name === call.name) ||
          !isDeepStrictEqual(JSON.parse(call.args), block.arguments)) invalid();
      calls.set(call.id, { ...call, fields });
    }
    finish = undefined;
    batches++;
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
  return { tools, capture, accept, restore, allowedPosts: () => batches + 1,
    clear() { calls.clear(); pending.clear(); fields = {}; batches = 0; finish = undefined; },
  };
}
