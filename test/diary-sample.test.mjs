import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { sampleBook } from '../experiments/diary-sample.mjs';
import { createVcpMemory } from '../runtime/vcp-memory.mjs';

const book = () => sampleBook('Demo', () => ({ date: '2026-01-01', time: '09:00' }));
const entry = { content: '种下薄荷', tags: ['薄荷', '阳台'] };

test('append preserves body and ordered tags; mock hit reaches real recall adapter', async t => {
  const b = book();
  const first = b.diary_create(entry);
  const next = b.diary_update({ ...first, content: '发芽了', tags: ['阳台', '发芽'] });
  assert.deepEqual(next, { id: first.id, revision: 2 });
  const text = b.preview(first.id);
  assert.equal(text, '[2026-01-01] - Demo\n[09:00] 种下薄荷\n[2026-01-01 09:00] 发芽了\nTag: 薄荷, 阳台, 发芽');
  const diary = 'Demo';
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ direct: [{ diary, text, file: 'sample.txt', score: 1 }], associated: [], association: null }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const source = createVcpMemory({ port: server.address().port, diary, token: 'fixture-read-only' });
  t.after(() => source.revoke());
  assert.equal(await source.recall('薄荷', AbortSignal.timeout(3000)), text);
});

test('stale, foreign and revoked updates do not write', () => {
  const b = book();
  const args = { ...entry, ...b.diary_create(entry) };
  assert.throws(() => book().diary_update(args), /CONFLICT/);
  b.diary_update(args);
  const before = b.preview(args.id);
  assert.throws(() => b.diary_update(args), /CONFLICT/);
  assert.equal(b.preview(args.id), before);
  b.revoke();
  assert.throws(() => b.diary_create(entry), /REVOKED/);
  assert.throws(() => b.diary_update(args), /REVOKED/);
});

test('reject embedded tag lines, local file links and multiline tags', () => {
  for (const content of ['a\nTag: b', 'file:///example']) assert.throws(() => book().diary_create({ ...entry, content }), /INVALID_BODY/);
  assert.throws(() => book().diary_create({ ...entry, tags: ['a\nb'] }), /INVALID_TAGS/);
});
