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
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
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
    assert.deepEqual(Reflect.ownKeys(store).sort(), ['clear', 'list', 'load', 'remove', 'save'].sort());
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

test('lists only public configs, upgrades v1, replaces normalized addresses and clears all services', async () => {
  await withDirectory(async dir => {
    const store = await openProfileStore(dir);
    assert.deepEqual(await store.list(), []);
    const legacy = makeSettings();
    await fs.writeFile(path.join(dir, 'profile.json'), JSON.stringify({ version: 1, ...legacy }));
    delete legacy.config.maxTokens;
    assert.deepEqual(await store.list(), [legacy.config]);
    const second = { ...legacy.config, baseUrl: 'https://b.example/v1', modelId: 'b' };
    const third = { ...legacy.config, baseUrl: 'https://c.example/v1', modelId: 'c' };
    await Promise.all([second, third].map(config => store.save({ config, aliases: [] })));
    assert.deepEqual(await store.list(), [third, second, legacy.config]);
    const updated = { ...second, modelId: 'fast', modelIds: ['b', 'fast'], reasoningEffort: 'low' };
    const pending = store.save({ config: { ...updated, baseUrl: 'https://B.example:443/v1/' }, aliases: [] });
    updated.modelIds.push('not-saved');
    await pending;
    updated.modelIds.pop();
    const reopened = await openProfileStore(dir);
    const providers = await reopened.list();
    assert.deepEqual(providers, [updated, third, legacy.config]);
    assert.ok(Object.isFrozen(providers) && providers.every(Object.isFrozen));
    assert.ok(Object.isFrozen(providers[0].modelIds));
    assert.deepEqual(await reopened.load(), { config: updated, aliases: [] });
    assert.deepEqual(JSON.parse(await readDisk(dir)), { version: 2, providers, aliases: [] });
    await reopened.clear();
    assert.deepEqual(await reopened.list(), []);
    assert.equal(await reopened.load(), null);
  });
});

test('v2 model limit holds for direct saves and implicit merges without corrupting the last valid file', async () => {
  await withDirectory(async dir => {
    const store = await openProfileStore(dir);
    const config = makeConfig();
    const models = Array.from({ length: 128 }, (_, i) => ({ ...config, modelId: `variant-${i}` }));
    await store.save({ config, aliases: [], models });
    const before = await readDisk(dir);
    const extra = { ...config, modelId: 'overflow' };
    await assert.rejects(store.save({ config, aliases: [], models: [...models, extra] }), /INVALID_SETTINGS/);
    await assert.rejects(store.save({ config: extra, aliases: [] }), /INVALID_SETTINGS/);
    assert.equal(await readDisk(dir), before);
    assert.equal((await store.load()).models.length, models.length);
  });
});

test('v2 keeps per-model settings across provider saves and groups only the directory', async () => {
  await withDirectory(async dir => {
    const store = await openProfileStore(dir);
    const aliases = ['助手', 'VarRules'];
    const config = { baseUrl: 'http://127.0.0.1:18080/v1', modelId: 'a', contextWindow: 8192, temperature: 0 };
    const second = { ...config, modelId: 'b', contextWindow: 65536, temperature: 0.7, reasoningEffort: 'high' };
    const other = { ...config, baseUrl: 'https://other.example/v1', modelIds: ['c', 'a'] };
    const settings = { config, aliases, models: [second, other] };
    const models = [{ ...second, baseUrl: 'http://localhost:18080/v1/' }, other];
    const pending = store.save({ ...settings, models });
    models[0].temperature = 1.7;
    models.pop();
    await pending;
    assert.deepEqual(await store.load(), settings);
    assert.deepEqual(JSON.parse(await readDisk(dir)), { version: 2, ...settings });
    const providers = await store.list();
    assert.deepEqual(providers, [{ ...config, modelIds: ['a', 'b'] }, other]);
    assert.ok(Object.isFrozen(providers[0]) && Object.isFrozen(providers[0].modelIds));
    const updated = { ...providers[0], temperature: 1, reasoningEffort: 'low' };
    await store.save({ config: updated, aliases });
    const reopened = await openProfileStore(dir);
    const loaded = await reopened.load();
    assert.deepEqual(loaded, { ...settings, config: updated });
    assert.ok(Object.isFrozen(loaded.models) && loaded.models.every(Object.isFrozen));
    await reopened.save({ config: second, aliases });
    assert.deepEqual(await reopened.load(), { config: second, aliases, models: [updated, other] });
    assert.deepEqual(await reopened.list(), [{ ...second, modelIds: ['b', 'a'] }, other]);
  });
});

test('H2 v2 strips legacy caps without rewriting on read and retains providers on HEAD save', async () => {
  await withDirectory(async dir => {
    const store = await openProfileStore(dir);
    const aliases = ['助手'];
    const primary = { baseUrl: 'https://a.example/v1', modelId: 'a', contextWindow: 16384, reasoningEffort: 'low' };
    const second = { ...primary, baseUrl: 'https://b.example/v1', modelIds: ['b', 'a'], temperature: 0.7 };
    const disk = { version: 2, providers: [primary, second].map(item => ({ ...item, maxTokens: 512 })), aliases };
    await fs.writeFile(path.join(dir, 'profile.json'), JSON.stringify(disk));
    assert.deepEqual(await store.list(), [primary, second]);
    const loaded = await store.load();
    assert.deepEqual(loaded, { config: primary, aliases });
    assert.deepEqual(JSON.parse(await readDisk(dir)), disk);
    await store.save(loaded);
    assert.deepEqual(JSON.parse(await readDisk(dir)), { version: 2, providers: [primary, second], aliases });
    const extra = { ...primary, modelId: 'c', contextWindow: 4096 };
    await store.save({ ...loaded, models: [extra] });
    assert.deepEqual(await store.load(), { config: primary, models: [extra, second], aliases });
    assert.deepEqual(await store.list(), [{ ...primary, modelIds: ['a', 'c'] }, second]);
  });
});

test('rejects corrupt multi-service files without overwriting them or returning partial configs', async () => {
  await withDirectory(async dir => {
    const store = await openProfileStore(dir);
    const config = makeConfig();
    const other = makeConfig({ baseUrl: 'https://other.example/v1' });
    for (const providers of [[], [config, { ...config, baseUrl: config.baseUrl + '/' }],
      [config, { ...other, apiKey: FAKE_KEY }], [config, { ...other, resources: {} }],
      [config, { ...other, history: [] }], [config, { ...other, system: 'private' }]]) {
      const data = JSON.stringify({ version: 2, providers, aliases: [] });
      await fs.writeFile(path.join(dir, 'profile.json'), data);
      await assertCode(store.list(), 'SETTINGS_STORAGE');
      await assertCode(store.load(), 'SETTINGS_STORAGE');
      await assertCode(store.save(makeSettings()), 'SETTINGS_STORAGE');
      assert.equal(await readDisk(dir), data);
    }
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

    const item = makeConfig({ modelId: 'extra' });
    for (const models of [[item, { ...item, baseUrl: 'http://localhost:18080/v1' }],
      [item, { ...item, apiKey: FAKE_KEY }], new Array(1), new Proxy([item], {})]) {
      await assertCode(store.save(makeSettings({ models })), 'INVALID_SETTINGS');
    }
    for (const config of [
      { ...makeConfig(), modelIds: ['other'] },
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

test('remove deletes only the normalized target service and unlinks profile.json when empty', async () => {
  await withDirectory(async dir => {
    const store = await openProfileStore(dir);
    assert.equal(await store.remove('https://missing.example/v1'), false);
    const first = makeConfig({ baseUrl: 'https://one.example/v1', modelId: 'm1' });
    const second = makeConfig({ baseUrl: 'https://two.example/v1', modelId: 'm2' });
    await store.save({ config: first, aliases: ['Rule'], models: [second] });
    delete second.maxTokens;
    assert.equal(await store.remove('https://ONE.example:443/v1/'), true);
    assert.deepEqual(await store.list(), [second]);
    assert.equal(await store.remove('https://one.example/v1'), false);
    assert.equal(await store.remove('https://two.example/v1'), true);
    assert.equal(await store.load(), null);
    await assertCode(store.remove('not-a-url'), 'INVALID_SETTINGS');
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