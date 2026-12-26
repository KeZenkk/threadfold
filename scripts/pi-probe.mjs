import assert from 'node:assert/strict';
import { runAgentLoop } from '@earendil-works/pi-agent-core';
import { createModels, fauxProvider, fauxAssistantMessage as answer, fauxToolCall } from '@earendil-works/pi-ai';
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
