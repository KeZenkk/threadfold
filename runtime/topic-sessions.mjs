import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isId, openHistory } from './history.mjs';
import { createSession } from './session.mjs';

export function topicSessions(root, registry, topics, notify, open = openHistory, executorFor, onDrop) {
  const pending = new Map();
  const retiring = new Set();
  let closing = false;
  async function select(agentId, id) {
    const row = registry.select(agentId, id);
    if (row.error) return row;
    if (retiring.has(row.scope)) return { error: 'FORBIDDEN' };
    if (topics.has(row.scope)) return row;
    if (closing) return { error: 'CLOSED' };
    const { scope } = row;
    if (!pending.has(scope)) {
      // Only validated registry IDs reach the filesystem, never the opaque scope.
      const path = join(root, `topic-${row.agentId}-${row.id}`);
      pending.set(scope, open(path).then(history => {
        if (!retiring.has(scope)) {
          topics.set(scope, createSession(history, event => notify(scope, event), executorFor?.(row)));
        }
      }).finally(() => pending.delete(scope)));
    }
    await pending.get(scope);
    if (closing) return { error: 'CLOSED' };
    if (retiring.has(scope)) return { error: 'FORBIDDEN' };
    return registry.select(agentId, id);
  }
  async function retireScopes(scopes) {
    await Promise.allSettled(scopes.map(s => pending.get(s)).filter(Boolean));
    for (const scope of scopes) {
      const session = topics.get(scope);
      if (!session) continue;
      if (session.activeRunId) session.stop(session.activeRunId);
      await session.close();
      topics.delete(scope);
    }
    onDrop?.(scopes);
  }
  async function deleteTopic(agentId, id) {
    if (closing) return { error: 'CLOSED' };
    if (!isId(agentId) || !isId(id)) return { error: 'INVALID' };
    const row = registry.select(agentId, id);
    if (row.error) return row;
    retiring.add(row.scope);
    try {
      await retireScopes([row.scope]);
      if (closing) return { error: 'CLOSED' };
      const removed = await registry.deleteTopic(agentId, id);
      if (!removed.error) {
        await rm(join(root, `topic-${agentId}-${id}`), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
      return removed;
    } finally {
      retiring.delete(row.scope);
    }
  }
  async function deleteAgent(id) {
    if (closing) return { error: 'CLOSED' };
    if (!isId(id)) return { error: 'INVALID' };
    const list = registry.listTopics(id);
    if (list.error) return list;
    const scopes = list.map(t => t.scope);
    for (const s of scopes) retiring.add(s);
    try {
      await retireScopes(scopes);
      if (closing) return { error: 'CLOSED' };
      const removed = await registry.deleteAgent(id);
      if (!removed.error) {
        await Promise.allSettled([
          ...removed.topicIds.map(tid => rm(join(root, `topic-${id}-${tid}`), { recursive: true, force: true, maxRetries: 3 })),
          rm(join(root, 'agents', id), { recursive: true, force: true, maxRetries: 3 }),
          rm(join(root, `agent-art-${id}-avatar.png`), { force: true }),
          rm(join(root, `agent-art-${id}-cover.png`), { force: true }),
        ]);
      }
      return removed;
    } finally {
      for (const s of scopes) retiring.delete(s);
    }
  }
  async function close() {
    closing = true;
    await Promise.allSettled(pending.values());
    return Promise.all([...topics.values()].map(session => session.close()));
  }
  function resume() {
    for (const session of topics.values()) session.resume();
    closing = false;
  }
  return { directory: { ...registry, select, deleteTopic, deleteAgent }, close, resume };
}
