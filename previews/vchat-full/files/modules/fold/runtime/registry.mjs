import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { isId } from './history.mjs';

const validName = name => typeof name === 'string' && name.length <= 128 && !!name.trim();
const scopeOf = (agentId, id) => `${agentId}:${id}`;

export {parse as parseRegistry};
function parse(raw) {
  const doc = JSON.parse(raw);
  const ids = new Set();
  function valid(row) {
    if (!isId(row?.id) || ids.has(row.id) || !validName(row.name)) return false;
    ids.add(row.id);
    return true;
  }
  if (doc?.version !== 1 || !Array.isArray(doc.agents) || !Array.isArray(doc.topics) ||
      !doc.agents.every(a => valid(a) && Object.keys(a).length === 2) ||
      !doc.topics.every(t => valid(t) && Object.keys(t).length === 4 &&
        doc.agents.some(a => a.id === t.agentId) && t.scope === scopeOf(t.agentId, t.id))) {
    throw new Error('INVALID_REGISTRY');
  }
  return doc;
}

// One handle per data root, owned by the main process. Readers see only committed rows.
export async function openRegistry(root, io = fs) {
  await io.mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, 'registry.json');
  let state;
  try {
    state = parse(await io.readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { version: 1, agents: [], topics: [] };
  }

  let tail = Promise.resolve();
  function commit(change) {
    const task = tail.then(async () => {
      const next = structuredClone(state);
      const row = change(next);
      if (!row) return { error: 'FORBIDDEN' };
      const tmp = `${path}.${randomUUID()}.tmp`;
      try {
        await io.writeFile(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
        // A Windows file indexer can briefly deny replacement. Never replay change().
        for (let retry = 0; ; retry++) {
          try {
            await io.rename(tmp, path);
            break;
          } catch (error) {
            if (retry >= 3 || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
            await delay(15 * 2 ** retry);
          }
        }
      } catch (error) {
        await io.unlink(tmp).catch(() => {});
        throw error;
      }
      state = next;
      return structuredClone(row);
    });
    tail = task.catch(() => {});
    return task;
  }

  function write(name, change) {
    if (!validName(name)) return tail.then(() => ({ error: 'INVALID' }));
    const trimmed = name.trim();
    return commit(next => change(next, trimmed));
  }

  function rename(row, name) {
    if (row) row.name = name;
    return row;
  }
  const hasAgent = agentId => state.agents.some(a => a.id === agentId);
  const owned = (doc, agentId, id) => doc.topics.find(t => t.agentId === agentId && t.id === id);
  return {
    hasAgent,
    listAgents: () => structuredClone(state.agents),
    listTopics: agentId => hasAgent(agentId)
      ? structuredClone(state.topics.filter(t => t.agentId === agentId)) : { error: 'FORBIDDEN' },
    select: (agentId, id) => structuredClone(owned(state, agentId, id) ?? { error: 'FORBIDDEN' }),
    createAgent: name => write(name, (doc, name) => {
      const row = { id: randomUUID(), name };
      doc.agents.push(row);
      return row;
    }),
    renameAgent: (id, name) => write(name, (doc, name) => rename(doc.agents.find(a => a.id === id), name)),
    createTopic: (agentId, name) => write(name, (doc, name) => {
      if (!doc.agents.some(a => a.id === agentId)) return;
      const id = randomUUID();
      const row = { id, agentId, name, scope: scopeOf(agentId, id) };
      doc.topics.push(row);
      return row;
    }),
    renameTopic: (agentId, id, name, expected) => write(name, (doc, name) => {
      const row = owned(doc, agentId, id);
      if (expected !== undefined && row?.name !== expected) return;
      return rename(row, name);
    }),
    deleteTopic: (agentId, id) => {
      if (!isId(agentId) || !isId(id)) return tail.then(() => ({ error: 'INVALID' }));
      return commit(doc => {
        const index = doc.topics.findIndex(t => t.agentId === agentId && t.id === id);
        if (index < 0) return;
        const [row] = doc.topics.splice(index, 1);
        return { deleted: true, id: row.id, agentId: row.agentId, scope: row.scope };
      });
    },
    deleteAgent: id => {
      if (!isId(id)) return tail.then(() => ({ error: 'INVALID' }));
      return commit(doc => {
        const index = doc.agents.findIndex(a => a.id === id);
        if (index < 0) return;
        doc.agents.splice(index, 1);
        const removed = doc.topics.filter(t => t.agentId === id);
        doc.topics = doc.topics.filter(t => t.agentId !== id);
        return {
          deleted: true,
          id,
          scopes: removed.map(t => t.scope),
          topicIds: removed.map(t => t.id),
        };
      });
    },
  };
}
