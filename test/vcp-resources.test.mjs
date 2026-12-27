import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openVcpResources } from '../runtime/adapters/vcp-resources.mjs';

const MAX_BYTES = 65536;

async function withFixture(run) {
  // Windows runners can expose TMP through an 8.3 alias. Authorize the real root.
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'threadfold-vcp-'));
  try {
    await fs.mkdir(path.join(root, 'Agent'));
    await fs.mkdir(path.join(root, 'TVStxt'));
    await fs.writeFile(path.join(root, 'Agent', 'demo.txt'), '助手内容\n', 'utf8');
    await fs.writeFile(path.join(root, 'TVStxt', 'rules.txt'), '只用合成数据。\n', 'utf8');
    return await run(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function assertRejectsCode(action, code) {
  await assert.rejects(action, (error) => error instanceof Error && error.message === code);
}

function resourceConfig(root, files = { 助手: 'Agent/demo.txt', VarRules: 'TVStxt/rules.txt' }) {
  return { root, files };
}

test('opens a frozen resource set and lazily reads a snapshotted mapping', async () => {
  await withFixture(async (root) => {
    const files = {
      助手: 'Agent/demo.txt',
      VarRules: 'TVStxt/rules.txt',
      缺失: 'TVStxt/not-created.txt'
    };
    const resources = await openVcpResources(resourceConfig(root, files));
    files.助手 = 'Agent/changed.txt';

    assert.equal(Object.isFrozen(resources), true);
    assert.deepEqual(Reflect.ownKeys(resources).sort(), ['read', 'revoke', 'signal'].sort());
    assert.equal(resources.signal.aborted, false);
    assert.equal(await resources.read('助手'), '助手内容\n');
    assert.equal(await resources.read('VarRules'), '只用合成数据。\n');
    await assertRejectsCode(resources.read('缺失'), 'RESOURCE_UNAVAILABLE');
  });
});

test('rejects non-plain files, accessors, proxies, polluted prototypes and invalid aliases', async () => {
  await withFixture(async (root) => {
    const valid = { 助手: 'Agent/demo.txt' };
    await assertRejectsCode(openVcpResources(resourceConfig(root, [])), 'INVALID_RESOURCES');
    await assertRejectsCode(openVcpResources({ root, files: valid, extra: true }), 'INVALID_RESOURCES');

    let getterCalled = false;
    const accessorFiles = {};
    Object.defineProperty(accessorFiles, '助手', {
      enumerable: true,
      get() {
        getterCalled = true;
        return 'Agent/demo.txt';
      }
    });
    await assertRejectsCode(openVcpResources(resourceConfig(root, accessorFiles)), 'INVALID_RESOURCES');
    assert.equal(getterCalled, false);

    const proxied = new Proxy(valid, {});
    await assertRejectsCode(openVcpResources(resourceConfig(root, proxied)), 'INVALID_RESOURCES');

    const inherited = Object.create({ 助手: 'Agent/demo.txt' });
    await assertRejectsCode(openVcpResources(resourceConfig(root, inherited)), 'INVALID_RESOURCES');

    for (const alias of ['Date', 'Time', 'Today', '__proto__', 'prototype', 'constructor', 'bad.alias']) {
      const files = { [alias]: 'TVStxt/rules.txt' };
      await assertRejectsCode(openVcpResources(resourceConfig(root, files)), 'INVALID_RESOURCES');
    }

    const twoAgents = { 一: 'Agent/demo.txt', 二: 'Agent/other.txt' };
    await assertRejectsCode(openVcpResources(resourceConfig(root, twoAgents)), 'INVALID_RESOURCES');
  });
});

test('rejects path traversal, alternate data streams, device names and non-text mappings', async () => {
  await withFixture(async (root) => {
    const badPaths = [
      '/tmp/demo.txt',
      'C:/demo.txt',
      'Agent\\demo.txt',
      'Agent/../TVStxt/rules.txt',
      'Agent/./demo.txt',
      'Agent/demo.txt:secret',
      'Agent/CON.txt',
      'Agent/LPT¹.txt',
      'TVStxt/COM².txt',
      'Agent/aux.txt',
      'TVStxt/rules.md',
      'Other/rules.txt',
      'Agent/demo.txt/'
    ];
    for (const value of badPaths) {
      await assertRejectsCode(
        openVcpResources(resourceConfig(root, { 资源: value })),
        'INVALID_RESOURCES'
      );
    }
  });
});

if (process.platform === 'win32') {
  test('rejects non-drive roots before any filesystem lookup', async t => {
    const probe = t.mock.method(fs, 'lstat', async () => { throw new Error('unexpected lookup'); });
    for (const root of ['//example.invalid/share', '//?/C:/example', '/relative-to-drive']) {
      await assertRejectsCode(openVcpResources(resourceConfig(root)), 'INVALID_RESOURCES');
    }
    assert.equal(probe.mock.callCount(), 0);
  });
}

test('enforces strict UTF-8 and the 65536-byte read limit', async () => {
  await withFixture(async (root) => {
    await fs.writeFile(path.join(root, 'TVStxt', 'exact.txt'), Buffer.alloc(MAX_BYTES, 0x41));
    await fs.writeFile(path.join(root, 'TVStxt', 'large.txt'), Buffer.alloc(MAX_BYTES + 1, 0x42));
    await fs.writeFile(path.join(root, 'TVStxt', 'invalid.txt'), Buffer.from([0xc3, 0x28]));
    const resources = await openVcpResources(resourceConfig(root, {
      exact: 'TVStxt/exact.txt',
      large: 'TVStxt/large.txt',
      invalid: 'TVStxt/invalid.txt'
    }));

    const exact = await resources.read('exact');
    assert.equal(exact.length, MAX_BYTES);
    assert.equal(exact[0], 'A');
    await assertRejectsCode(resources.read('large'), 'RESOURCE_UNAVAILABLE');
    await assertRejectsCode(resources.read('invalid'), 'RESOURCE_UNAVAILABLE');
  });
});

test('rejects a linked root and a linked category (Windows junction or directory symlink)', async () => {
  await withFixture(async root => {
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    const linkedRoot = path.join(root, 'linked');
    await fs.symlink(path.join(root, 'Agent'), linkedRoot, kind);
    await assertRejectsCode(openVcpResources(resourceConfig(linkedRoot)), 'INVALID_RESOURCES');
    const resources = await openVcpResources(resourceConfig(root));
    await fs.rename(path.join(root, 'Agent'), path.join(root, 'other'));
    await fs.symlink(path.join(root, 'other'), path.join(root, 'Agent'), kind);
    await assertRejectsCode(resources.read('助手'), 'RESOURCE_UNAVAILABLE');
  });
});

test('rejects a file link in the authorized slot', async t => {
  await withFixture(async root => {
    const target = path.join(root, 'Agent', 'demo.txt');
    const slot = path.join(root, 'TVStxt', 'link.txt');
    try {
      await fs.symlink(target, slot, 'file');
    } catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      t.diagnostic('File symlink creation denied (EPERM); using an actual junction at the file slot');
      await fs.symlink(path.dirname(target), slot, 'junction');
    }
    const resources = await openVcpResources(resourceConfig(root, { link: 'TVStxt/link.txt' }));
    await assertRejectsCode(resources.read('link'), 'RESOURCE_UNAVAILABLE');
  });
});

test('rejects a multiply linked regular file', async () => {
  await withFixture(async root => {
    const resources = await openVcpResources(resourceConfig(root));
    await fs.link(path.join(root, 'Agent', 'demo.txt'), path.join(root, 'second.txt'));
    await assertRejectsCode(resources.read('助手'), 'RESOURCE_UNAVAILABLE');
  });
});

for (const reason of ['FORBIDDEN', 'ABORTED']) {
  test(`read checks ${reason} after closing the real file`, async t => {
    await withFixture(async root => {
      const resources = await openVcpResources(resourceConfig(root));
      const caller = new AbortController();
      const open = fs.open;
      const spy = t.mock.method(fs, 'open', async (...args) => {
        const handle = await open(...args);
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          if (reason === 'FORBIDDEN') resources.revoke();
          else caller.abort();
        };
        return handle;
      }, { times: 1 });
      await assertRejectsCode(resources.read('助手', { signal: caller.signal }), reason);
      assert.equal(spy.mock.callCount(), 1);
      if (reason === 'ABORTED') assert.equal(await resources.read('助手'), '助手内容\n');
    });
  });
}

test('supports caller cancellation and synchronous idempotent revocation', async () => {
  await withFixture(async (root) => {
    const resources = await openVcpResources(resourceConfig(root));
    const caller = new AbortController();
    caller.abort();
    await assertRejectsCode(resources.read('助手', { signal: caller.signal }), 'ABORTED');

    const pending = resources.read('助手');
    resources.revoke();
    assert.equal(resources.signal.aborted, true);
    assert.equal(resources.revoke(), undefined);
    await assertRejectsCode(pending, 'FORBIDDEN');
    await assertRejectsCode(resources.read('助手'), 'FORBIDDEN');
  });
});

test('uses fixed redacted errors and does not expose root or file contents', async () => {
  await withFixture(async (root) => {
    const secretText = 'synthetic-only-content-should-not-be-in-error';
    await fs.writeFile(path.join(root, 'TVStxt', 'bad.txt'), Buffer.from([0xff, 0xfe, 0xfd]));
    const resources = await openVcpResources(resourceConfig(root, { bad: 'TVStxt/bad.txt' }));
    let error;
    try {
      await resources.read('bad');
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.message, 'RESOURCE_UNAVAILABLE');
    const visible = `${error.message}\n${error.stack ?? ''}`;
    assert.equal(visible.includes(root), false);
    assert.equal(visible.includes(secretText), false);
  });
});