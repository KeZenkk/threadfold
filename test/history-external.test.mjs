import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHistory } from '../modules/fold/runtime/history.mjs';

for (const stage of ['begin', 'finish']) {
  for (const fault of ['changed', 'deleted', 'full']) {
    test(`A06 ${stage}: ${fault} before replacement`, async t => {
      const root = await fs.mkdtemp(join(tmpdir(), 'fold-a06-'));
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      const dir = join(root, 'topic');
      const path = join(dir, 'history.json');
      let armed = false;
      const history = await openHistory(dir, { ...fs, async writeFile(file, data, opts) {
        await fs.writeFile(file, data, opts);
        if (!armed) return;
        if (fault === 'changed') await fs.appendFile(path, '\n');
        if (fault === 'deleted') await fs.unlink(path);
        if (fault === 'full') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }});
      const id = randomUUID();
      const begin = () => history.begin({ requestId: randomUUID(), revision: 0, user: 'hello' }, id);
      if (stage === 'finish') await begin();
      const before = history.read();
      const raw = await fs.readFile(path, 'utf8');
      armed = true;
      const expected = { changed: { message: 'HISTORY_CHANGED' }, deleted: { code: 'ENOENT' }, full: { code: 'ENOSPC' } };
      await assert.rejects(stage === 'begin' ? begin() : history.finish(id, 1, 'completed', 'answer'), expected[fault]);
      assert.deepEqual(history.read(), before);
      if (fault === 'deleted') {
        await assert.rejects(openHistory(dir), { code: 'ENOENT' });
        assert.deepEqual(await fs.readdir(dir), []);
      } else {
        assert.deepEqual(await fs.readdir(dir), ['history.json']);
        assert.equal(await fs.readFile(path, 'utf8'), raw + (fault === 'changed' ? '\n' : ''));
      }
    });
  }
}
