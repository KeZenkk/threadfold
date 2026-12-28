import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

export const isId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const isText = value => typeof value === 'string' && /\S/.test(value);
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const isImage = value => Boolean(
  value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === 3 &&
  typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 256 &&
  IMAGE_MIMES.has(value.mimeType) &&
  typeof value.data === 'string' && value.data.length > 0 && value.data.length <= 6_000_000 &&
  value.data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value.data)
);
export const hasImages = list => Array.isArray(list) && list.length >= 1 && list.length <= 8 && list.every(isImage);
export function sameImages(left, right) {
  const a = left?.length ? left : null;
  const b = right?.length ? right : null;
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((img, i) => img.name === b[i].name && img.mimeType === b[i].mimeType && img.data === b[i].data);
}

function validUserTurn(t) {
  const withImages = Object.hasOwn(t, 'images');
  if (withImages && !hasImages(t.images)) return false;
  return isText(t.user) || (withImages && t.user === '');
}

function parse(raw) {
  const doc = JSON.parse(raw);
  const ids = new Set();
  const valid = doc?.version === 1 && Array.isArray(doc.turns) &&
    Number.isSafeInteger(doc.revision) &&
    doc.revision >= doc.turns.length * 2 - Number(doc.turns.at(-1)?.status === 'pending') &&
    doc.turns.every((t, i) => {
      if (!isId(t?.requestId) || !isId(t.runId) || ids.has(t.requestId) || ids.has(t.runId) ||
          t.requestId === t.runId || !validUserTurn(t)) return false;
      ids.add(t.requestId).add(t.runId);
      if (Object.hasOwn(t, 'partial') && (t.status !== 'failed' || !isText(t.partial))) return false;
      if (t.status === 'completed') return isText(t.assistant);
      return !Object.hasOwn(t, 'assistant') && (['failed', 'cancelled', 'interrupted'].includes(t.status) ||
        (t.status === 'pending' && i === doc.turns.length - 1));
    });
  if (!valid) throw new Error('INVALID_HISTORY');
  return doc;
}

// Only the main process opens one handle per registered topic. The directory
// is created once; a missing file inside an existing directory is not a new chat.
export async function openHistory(dir, io = fs) {
  const path = join(dir, 'history.json');
  try {
    await io.mkdir(dir, { mode: 0o700 });
    await io.writeFile(path, JSON.stringify({ version: 1, revision: 0, turns: [] }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  async function load() {
    const stat = await io.lstat(path);
    if (!stat.isFile()) throw new Error('INVALID_HISTORY');
    return io.readFile(path, 'utf8');
  }
  let raw = await load();
  let doc = parse(raw);
  let writing = false;
  async function commit(turns) {
    if (writing) throw new Error('BUSY');
    const next = { version: 1, revision: doc.revision + 1, turns };
    if (!Number.isSafeInteger(next.revision)) throw new Error('INVALID_HISTORY');
    const data = JSON.stringify(next);
    const tmp = path + '.' + randomUUID() + '.tmp';
    writing = true;
    let renamed = false;
    try {
      await io.writeFile(tmp, data, { flag: 'wx', mode: 0o600, flush: true });
      if (await load() !== raw) throw new Error('HISTORY_CHANGED');
      try { await io.rename(tmp, path); renamed = true; }
      catch (error) { if (await load() !== data) throw error; }
      raw = data;
      doc = next;
    } finally {
      if (!renamed) await io.rm(tmp, { force: true }).catch(() => {});
      writing = false;
    }
  }
  const history = {
    get revision() { return doc.revision; },
    read: () => structuredClone(doc),
    receipt(requestId, user, images) {
      const prior = doc.turns.find(t => t.requestId === requestId);
      if (!prior) return;
      if (prior.user !== user || !sameImages(prior.images, images)) return { error: 'CONFLICT' };
      return { runId: prior.runId, revision: doc.revision, status: prior.status };
    },
    async begin({ requestId, user, images, revision }, runId) {
      const validPayload = images === undefined
        ? isText(user)
        : (hasImages(images) && (isText(user) || user === ''));
      if (!isId(requestId) || !isId(runId) || !validPayload || runId === requestId) throw new Error('INVALID');
      if (doc.revision !== revision || doc.turns.at(-1)?.status === 'pending' ||
          doc.turns.some(t => [requestId, runId].some(id => id === t.requestId || id === t.runId))) throw new Error('CONFLICT');
      const turn = { requestId, runId, user, status: 'pending' };
      if (images) turn.images = images.map(({ name, mimeType, data }) => ({ name, mimeType, data }));
      await commit([...doc.turns, turn]);
    },
    async remove(runId, revision) {
      if (!isId(runId)) throw new Error('INVALID');
      if (doc.revision !== revision) throw new Error('CONFLICT');
      const index = doc.turns.findIndex(t => t.runId === runId);
      const target = doc.turns[index];
      if (!target || target.status === 'pending') throw new Error('CONFLICT');
      const nextTurns = doc.turns.toSpliced(index, 1);
      await commit(nextTurns);
      return { revision: doc.revision, removed: {
        user: target.user, ...(target.images ? { images: structuredClone(target.images) } : {}),
      } };
    },
    async finish(runId, revision, status, assistant) {
      const last = doc.turns.at(-1);
      if (doc.revision !== revision || last?.runId !== runId || last.status !== 'pending') throw new Error('CONFLICT');
      if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(status) ||
          (status === 'completed' && !isText(assistant))) throw new Error('INVALID');
      const turn = { ...last, status };
      if (status === 'completed') turn.assistant = assistant;
      else if (status === 'failed' && isText(assistant)) turn.partial = assistant;
      await commit([...doc.turns.slice(0, -1), turn]);
    },
  };
  const tail = doc.turns.at(-1);
  if (tail?.status === 'pending') await history.finish(tail.runId, doc.revision, 'interrupted');
  return history;
}
