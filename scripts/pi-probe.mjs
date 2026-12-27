import assert from 'node:assert/strict';
import { runAgentLoop } from '@earendil-works/pi-agent-core';
import { createModels, fauxProvider, fauxAssistantMessage as answer, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';

export async function probe(mode) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  assert.ok(major > 22 || major === 22 && minor >= 19);
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const requests = [];
  const events = [];
  let executions = 0;
  const plain = mode === 'plain';
  const tools = plain ? [] : [{
    name: 'fixture', label: 'Fixture', description: 'Read a constant', parameters: obj({}),
    async execute() {
      executions++;
      return { content: [{ type: 'text', text: 'fixture-value' }], details: {} };
    },
  }];
  const steps = [answer('ok')];
  if (!plain) steps.unshift(answer(fauxToolCall('fixture', {}, { id: 'lookup-1' }), {
    stopReason: mode === 'truncated' ? 'length' : 'toolUse',
  }));
  faux.setResponses(steps.map(step => context => {
    requests.push(structuredClone(context.messages));
    return step;
  }));
  const user = { role: 'user', content: 'ping', timestamp: 1 };
  const result = await runAgentLoop([user], {
    messages: [{ role: 'system', content: 'test', timestamp: 0 }], tools,
  }, {
    model: faux.getModel(), convertToLlm: messages => messages,
    beforeToolCall: async () => mode === 'denied' ? { block: true, reason: 'denied' } : undefined,
  }, event => { events.push(event.type); }, new AbortController().signal,
  (model, context, options) => models.streamSimple(model, context, options));

  assert.equal(faux.state.callCount, steps.length);
  assert.equal(requests.length, steps.length);
  for (const messages of [...requests, result]) {
    assert.deepEqual(messages.filter(m => m.role === 'user'), [user]);
  }
  assert.equal(events.filter(e => e === 'agent_end').length, 1);
  assert.equal(result.at(-1).stopReason, 'stop');
  assert.equal(result.at(-1).content[0].text, 'ok');
  assert.equal(executions, Number(mode === 'allowed'));
  if (!plain) {
    assert.deepEqual(requests[1].slice(0, -2), requests[0]);
    assert.deepEqual(requests[0].flatMap(m => m.toolsAdded ?? []).map(t => t.name), ['fixture']);
    const [assistant, receipt] = requests[1].slice(-2);
    assert.equal(assistant.role, 'assistant');
    assert.equal(assistant.content[0].type, 'toolCall');
    assert.equal(assistant.content[0].id, 'lookup-1');
    assert.equal(receipt.role, 'toolResult');
    assert.equal(receipt.toolCallId, assistant.content[0].id);
    assert.equal(receipt.isError, mode !== 'allowed');
    if (!receipt.isError) assert.equal(receipt.content[0].text, 'fixture-value');
  }
  return { mode, requests: requests.length, executions };
}

// Compare the execution table with declarations actually consumed by Pi's provider.
export async function probeChanges(hook) {
  const fx = fauxProvider(), models = createModels();
  models.setProvider(fx.provider);
  const actual = [], seen = [], users = [], executed = [];
  const tool = name => ({ name, label: name, description: name, parameters: obj({}),
    async execute() {
      executed.push(name);
      return { content: [{ type: 'text', text: 'receipt' }], details: {} };
    } });
  const load = tool('load'), read = tool('read');
  const user = { role: 'user', content: 'U', timestamp: 1 };
  const leaf = { role: 'leaf', content: 'M', timestamp: 2 };
  const names = tools => tools.map(t => t.name);
  fx.setResponses([answer(fauxToolCall('load', {}, { id: 't1' }), { stopReason: 'toolUse' }), answer('ok')]
    .map(step => ({ messages }) => {
      seen.push(names(getCurrentTools(messages)));
      assert.deepEqual(messages.filter(m => m.role === 'user').map(m => m.content), ['U', 'M']);
      return step;
    }));
  const change = context => ({ ...context, tools: [load, read] });
  const result = await runAgentLoop([user], {
    messages: [{ role: 'system', content: 'S', timestamp: 0 }], tools: [load],
  }, {
    model: fx.getModel(), toolExecution: 'sequential',
    prepareNextTurn: ({ context }) => hook === 'prepareNextTurn' ? { context: change(context) } : undefined,
    prepareRequest: ({ context }) => {
      const next = hook === 'prepareRequest' && actual.length === 1 ? change(context) : context;
      actual.push(names(next.tools));
      return { context: next };
    },
    transformContext: async ms => ms.flatMap(m => m === user ? [m, leaf] : [m]),
    convertToLlm: ms => ms.map(m => m === leaf ? { ...m, role: 'user' } : m),
  }, event => {
    if (event.type === 'message_end' && event.message.role === 'user') users.push(event.message);
  }, new AbortController().signal, (m, c, o) => models.streamSimple(m, c, o));
  assert.deepEqual(users, [user]);
  assert.deepEqual(executed, ['load']);
  assert.deepEqual(actual, [['load'], ['load', 'read']]);
  assert.deepEqual(seen, [['load'], hook === 'prepareNextTurn' ? ['load', 'read'] : ['load']]);
  assert.ok(!result.some(m => m.role === 'leaf' || m.content === 'M'));
  assert.equal(result.at(-1).content[0].text, 'ok');
}
