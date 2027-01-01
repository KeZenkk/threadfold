import test from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHistory } from '../modules/fold/runtime/history.mjs';

const child = `
  import * as fs from 'node:fs/promises';
  import { randomUUID } from 'node:crypto';
  import { openHistory } from '${new URL('../modules/fold/runtime/history.mjs', import.meta.url).href}';
  const [, dir, point] = process.argv;
  let n = 0;
  const h = await openHistory(dir, { ...fs, async rename(...args) {
    if (++n + ':before' === point) process.exit(73);
    await fs.rename(...args);
    if (n + ':after' === point) process.exit(73);
  }});
  const id = randomUUID();
  await h.begin({ requestId: randomUUID(), user: 'question', revision: 0 }, id);
  await h.finish(id, 1, 'completed', 'answer');
`;

for (const [point, status] of [['1:before', null], ['1:after', 'interrupted'],
  ['2:before', 'interrupted'], ['2:after', 'completed']]) {
  test(`A06 process exit at rename ${point}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'fold-crash-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, 'topic');
    await assert.rejects(promisify(execFile)(process.execPath,
      ['--input-type=module', '-e', child, dir, point], { timeout: 10000 }), { code: 73 });
    const doc = (await openHistory(dir)).read();
    assert.equal(doc.revision, status ? 2 : 0);
    assert.deepEqual(doc.turns.map(t => [t.user, t.status, t.assistant]),
      status ? [['question', status, status === 'completed' ? 'answer' : undefined]] : []);
    assert.deepEqual((await openHistory(dir)).read(), doc);
  });
}
