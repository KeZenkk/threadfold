import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openProfileStore } from '../runtime/profile-store.mjs';

const FAKE_KEY = 'profile-store-test-key-only';

function makeConfig(overrides = {}) {
  return {
    baseUrl: 'http://127.0.0.1:18080/v1',
    modelId: 'fixture-chat',
    contextWindow: 32768,
    maxTokens: 512,
    temperature: 0,
    ...overrides
  };
}

function makeSettings(overrides = {}) {
  return {
    config: makeConfig(),
    aliases: ['助手', 'VarRules'],
    ...overrides
  };
}

async function withDirectory(run) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'threadfold-profile-'));
  try {
    return await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function assertCode(action, code) {
  await assert.rejects(action, (error) => error instanceof Error && error.message === code);
}

async function readDisk(dir) {
  return fs.readFile(path.join(dir, 'profile.json'), 'utf8');
}

test('opens an existing directory and returns a frozen empty store', async () => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    assert.equal(Object.isFrozen(store), true);
    assert.deepEqual(Reflect.ownKeys(store).sort(), ['clear', 'load', 'save'].sort());
    assert.equal(await store.load(), null);
  });
});

test('saves and reloads only normalized public config and resource aliases', async () => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    const input = makeSettings({
      config: makeConfig({ baseUrl: 'http://127.0.0.1:18080/v1/' }),
      aliases: ['助手', 'VarRules']
    });
    const pending = store.save(input);
    input.config.modelId = 'mutated-after-call';
    input.aliases.push('mutated');
    assert.equal(await pending, undefined);

    const loaded = await store.load();
    assert.deepEqual(loaded, {
      config: {
        baseUrl: 'http://127.0.0.1:18080/v1',
        modelId: 'fixture-chat',
        contextWindow: 32768,
        temperature: 0
      },
      aliases: ['助手', 'VarRules']
    });
    assert.equal(Object.isFrozen(loaded), true);
    assert.equal(Object.isFrozen(loaded.config), true);
    assert.equal(Object.isFrozen(loaded.aliases), true);
    assert.throws(() => { loaded.config.modelId = 'tampered'; }, TypeError);
    assert.throws(() => { loaded.aliases.push('tampered'); }, TypeError);

    const disk = await readDisk(dir);
    assert.equal(disk.includes(FAKE_KEY), false);
    assert.equal(disk.includes(dir), false);
    assert.equal(disk.includes('Agent/'), false);
    assert.equal(disk.includes('TVStxt/'), false);
    assert.deepEqual(JSON.parse(disk), {
      version: 1,
      config: loaded.config,
      aliases: loaded.aliases
    });
  });
});

test('serializes saves in call order and a failed call does not block later work', async () => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    const first = makeSettings({ aliases: ['First'] });
    const second = makeSettings({ aliases: ['Second'] });
    const firstSave = store.save(first);
    const secondSave = store.save(second);
    await Promise.all([firstSave, secondSave]);
    assert.deepEqual((await store.load()).aliases, ['Second']);

    await assertCode(store.save({ config: makeConfig({ maxTokens: 32768 }), aliases: [] }), 'INVALID_SETTINGS');
    await store.save(makeSettings({ aliases: ['AfterFailure'] }));
    assert.deepEqual((await store.load()).aliases, ['AfterFailure']);
  });
});

test('rejects extra fields, accessors, proxies, duplicate aliases and invalid public config', async () => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    await assertCode(store.save({ ...makeSettings(), extra: true }), 'INVALID_SETTINGS');
    await assertCode(store.save(new Proxy(makeSettings(), {})), 'INVALID_SETTINGS');

    const accessor = makeSettings();
    Object.defineProperty(accessor, 'aliases', {
      enumerable: true,
      get() {
        throw new Error('getter must not run');
      }
    });
    await assertCode(store.save(accessor), 'INVALID_SETTINGS');

    for (const aliases of [
      ['助手', '助手'],
      ['Date'],
      ['bad.alias'],
      ['Agent/demo.txt'],
      Array.from({ length: 129 }, (_, index) => `A${index}`)
    ]) {
      await assertCode(store.save(makeSettings({ aliases })), 'INVALID_SETTINGS');
    }

    for (const config of [
      { ...makeConfig(), apiKey: FAKE_KEY },
      { ...makeConfig(), baseUrl: 'not-a-url' },
      { ...makeConfig(), maxTokens: 32768 }
    ]) {
      await assertCode(store.save(makeSettings({ config })), 'INVALID_SETTINGS');
    }
  });
});

test('rejects invalid store directories and preserves fixed errors without sensitive values', async () => {
  await withDirectory(async (dir) => {
    await assertCode(openProfileStore(path.join(dir, 'missing')), 'INVALID_SETTINGS');
    await assertCode(openProfileStore('relative-profile-dir'), 'INVALID_SETTINGS');

    const store = await openProfileStore(dir);
    await assertCode(store.save(makeSettings({ config: makeConfig({ maxTokens: 32768 }) })), 'INVALID_SETTINGS');
    const error = await store.load().catch((caught) => caught);
    assert.equal(error, null);
  });
});

test('rejects corrupt, unknown-version and oversized profile files', async () => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    const file = path.join(dir, 'profile.json');

    await fs.writeFile(file, '{bad json', 'utf8');
    await assertCode(store.load(), 'SETTINGS_STORAGE');

    await fs.writeFile(file, JSON.stringify({ version: 2, config: makeConfig(), aliases: [] }), 'utf8');
    await assertCode(store.load(), 'SETTINGS_STORAGE');

    await fs.writeFile(file, Buffer.alloc(65537, 0x41));
    await assertCode(store.load(), 'SETTINGS_STORAGE');
  });
});

test('clear is idempotent, removes only profile.json and leaves other files intact', async () => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    const other = path.join(dir, 'keep.txt');
    await fs.writeFile(other, 'synthetic keep', 'utf8');
    await store.save(makeSettings());
    assert.equal(await store.clear(), undefined);
    assert.equal(await store.clear(), undefined);
    assert.equal(await store.load(), null);
    assert.equal(await fs.readFile(other, 'utf8'), 'synthetic keep');
  });
});

test('rejects linked profile files when hard links are available', async (t) => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    await store.save(makeSettings());
    const linked = path.join(dir, 'profile-link.json');
    try {
      await fs.link(path.join(dir, 'profile.json'), linked);
    } catch {
      t.skip('hard links are unavailable in this test environment');
      return;
    }
    try {
      await assertCode(store.load(), 'SETTINGS_STORAGE');
      await assertCode(store.clear(), 'SETTINGS_STORAGE');
    } finally {
      await fs.unlink(linked).catch(() => undefined);
    }
  });
});

test('failure during replacement keeps the previous profile and cleans temporary files', async () => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    await store.save(makeSettings({ aliases: ['Stable'] }));
    const file = path.join(dir, 'profile.json');
    const original = await fs.readFile(file);
    await fs.rm(file);
    await fs.mkdir(file);
    await assertCode(store.save(makeSettings({ aliases: ['ShouldFail'] })), 'SETTINGS_STORAGE');
    await fs.rm(file, { recursive: true, force: true });
    await fs.writeFile(file, original);
    assert.deepEqual((await store.load()).aliases, ['Stable']);
    const entries = await fs.readdir(dir);
    assert.equal(entries.some((entry) => entry.endsWith('.profile.json.tmp')), false);
  });
});

test('rejects sparse arrays and non-canonical array index keys', async () => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    const sparse = [];
    sparse[1] = 'Rule';
    await assertCode(store.save(makeSettings({ aliases: sparse })), 'INVALID_SETTINGS');

    const nonCanonical = ['Rule'];
    Object.defineProperty(nonCanonical, '00', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: 'Other'
    });
    await assertCode(store.save(makeSettings({ aliases: nonCanonical })), 'INVALID_SETTINGS');
  });
});

test('does not replace a corrupt profile.json or create a replacement temp file', async () => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    const file = path.join(dir, 'profile.json');
    const corrupt = '{"version":1,"config":null,"aliases":["Rule"]}';
    await fs.writeFile(file, corrupt, 'utf8');

    await assertCode(store.save(makeSettings({ aliases: ['Replacement'] })), 'SETTINGS_STORAGE');
    assert.equal(await fs.readFile(file, 'utf8'), corrupt);
    const entries = await fs.readdir(dir);
    assert.equal(entries.some((entry) => entry.includes('.profile.json.') && entry.endsWith('.tmp')), false);
  });
});

test('does not unlink another instance temp file when exclusive creation collides', async () => {
  await withDirectory(async (dir) => {
    const store = await openProfileStore(dir);
    const originalNow = Date.now;
    const originalRandom = Math.random;
    const timestamp = 1712345678901;
    const competing = path.join(dir, `.profile.json.${process.pid}.${timestamp}.8.tmp`);
    Date.now = () => timestamp;
    Math.random = () => 0.5;
    try {
      await fs.writeFile(competing, 'other-instance-temp', 'utf8');
      await assertCode(store.save(makeSettings({ aliases: ['Collision'] })), 'SETTINGS_STORAGE');
      assert.equal(await fs.readFile(competing, 'utf8'), 'other-instance-temp');
    } finally {
      Date.now = originalNow;
      Math.random = originalRandom;
      await fs.unlink(competing).catch(() => undefined);
    }
  });
});

test('legacy saved caps disappear from both primary and extra models without rewriting on read', async () => {
  await withDirectory(async dir => {
    const store = await openProfileStore(dir);
    for (const version of [1, 2]) {
      const old = { version, ...makeSettings() };
      if (version === 2) old.models = [makeConfig({ modelId: 'second' })];
      await fs.writeFile(path.join(dir, 'profile.json'), JSON.stringify(old));
      const settings = await store.load();
      assert.deepEqual(JSON.parse(await readDisk(dir)), old);
      assert.equal(Object.hasOwn(settings.config, 'maxTokens'), false);
      if (version === 2) assert.deepEqual(settings.models, [{ ...settings.config, modelId: 'second' }]);
      await store.save(settings);
      assert.deepEqual(JSON.parse(await readDisk(dir)), { version, ...settings });
    }
  });
});