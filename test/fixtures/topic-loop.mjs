import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createModelProfile } from '../../runtime/model-profile.mjs';

export const frame = (content, finish_reason, usage) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { content }, finish_reason }], usage,
}) + '\n\n';
export const toolCall = (index, id, name, args) => ({
  index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});
export const toolReply = (...tool_calls) => 'data: ' + JSON.stringify({
  choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }],
}) + '\n\n';
export const done = 'data: [DONE]\n\n';
export const toolNames = req => req.tools.map(tool => tool.function.name).sort();
export const lastToolReceipt = req => req.messages.filter(m => m.role === 'tool').at(-1);

export async function loopback(t, reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    reply(res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const profile = modelId => createModelProfile({ baseUrl, modelId, contextWindow: 4096, maxTokens: 64 }, 'test-only');
  return { requests, profile };
}

export function input(user, delta = () => {}) {
  const runId = randomUUID();
  return { runId, delta, signal: AbortSignal.timeout(4000), history: { turns: [{ runId, user, status: 'pending' }] } };
}
