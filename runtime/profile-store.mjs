import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { TextDecoder, types } from 'node:util';
import { isBindingName } from './prompt/template.mjs';
import { createModelProfile, normalizeBaseUrl } from './model-profile.mjs';

const PROFILE_FILE = 'profile.json';
const MAX_BYTES = 64 * 1024;
const MAX_ALIASES = 128;
const MAX_EXTRA_MODELS = 128;
const ERROR_CODES = new Set(['INVALID_SETTINGS', 'SETTINGS_STORAGE']);
const FAKE_KEY = 'profile-store-validation-fixture-only';
const OPEN_FLAGS = fsConstants.O_RDONLY
  | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

function fail(code) {
  throw new Error(code);
}

function preserveStorageError(error) {
  if (error instanceof Error && ERROR_CODES.has(error.message)) throw error;
  fail('SETTINGS_STORAGE');
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (types.isProxy(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function ownDataSnapshot(value, allowedKeys, exactCount) {
  if (!isPlainObject(value)) fail('INVALID_SETTINGS');
  let keys;
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    fail('INVALID_SETTINGS');
  }
  if (exactCount !== undefined && keys.length !== exactCount) fail('INVALID_SETTINGS');
  const snapshot = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string' || !allowedKeys.has(key)) fail('INVALID_SETTINGS');
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      fail('INVALID_SETTINGS');
    }
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')
      || Object.hasOwn(descriptor, 'get') || Object.hasOwn(descriptor, 'set')) {
      fail('INVALID_SETTINGS');
    }
    snapshot[key] = descriptor.value;
  }
  return snapshot;
}

function snapshotArray(value, parse, keyOf, maxLength) {
  if (types.isProxy(value) || !Array.isArray(value) || (maxLength !== undefined && value.length > maxLength)) {
    fail('INVALID_SETTINGS');
  }
  let keys;
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    fail('INVALID_SETTINGS');
  }
  const snapshot = new Array(value.length);
  const seen = new Set();
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key !== 'string' || !/^(0|[1-9]\d*)$/u.test(key)) fail('INVALID_SETTINGS');
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= value.length || String(index) !== key) {
      fail('INVALID_SETTINGS');
    }
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      fail('INVALID_SETTINGS');
    }
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')
      || Object.hasOwn(descriptor, 'get') || Object.hasOwn(descriptor, 'set')) {
      fail('INVALID_SETTINGS');
    }
    const item = parse(descriptor.value);
    const identity = keyOf(item);
    if (seen.has(identity)) fail('INVALID_SETTINGS');
    seen.add(identity);
    snapshot[index] = item;
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(snapshot, index)) fail('INVALID_SETTINGS');
  }
  return Object.freeze(snapshot);
}

function snapshotAliases(value) {
  return snapshotArray(value, name => {
    if (!isBindingName(name)) fail('INVALID_SETTINGS');
    return name;
  }, name => name, MAX_ALIASES);
}

function normalizeConfig(value) {
  try {
    const profile = createModelProfile(value, FAKE_KEY);
    profile.revoke();
    return profile.config;
  } catch {
    fail('INVALID_SETTINGS');
  }
}

const modelKey = config => `${config.baseUrl} ${config.modelId}`;

function snapshotSettings(value) {
  const snapshot = ownDataSnapshot(value, new Set(['config', 'aliases', 'models']));
  const settings = { config: normalizeConfig(snapshot.config), aliases: snapshotAliases(snapshot.aliases) };
  if (Object.hasOwn(snapshot, 'models')) {
    settings.models = snapshotArray(snapshot.models, normalizeConfig, modelKey, MAX_EXTRA_MODELS);
  }
  return Object.freeze(settings);
}

// Only the provider directory groups IDs. load() retains each model's own settings.
function listProviders(settings) {
  if (!settings) return [];
  if (settings.providers) return settings.providers;
  if (!settings.models?.length) return [settings.config];
  const groups = new Map();
  for (const config of [settings.config, ...settings.models]) {
    let group = groups.get(config.baseUrl);
    if (!group) groups.set(config.baseUrl, group = { config, ids: new Set() });
    for (const id of config.modelIds ?? [config.modelId]) group.ids.add(id);
  }
  return Array.from(groups.values(), ({ config, ids }) => ids.size === (config.modelIds?.length ?? 1)
    ? config : Object.freeze({ ...config, modelIds: Object.freeze([...ids]) }));
}

function savedDocument(previous, { config, aliases, models }) {
  if (models || previous?.models) {
    // A provider-only save must not overwrite other models at the same address.
    const retained = models ? previous?.providers ?? [] : [previous.config, ...previous.models];
    if (!retained.length) return { version: 2, config, models, aliases };
    const selected = modelKey(config);
    const byModel = new Map((models ?? []).map(item => [modelKey(item), item]));
    for (const item of retained) {
      const key = modelKey(item);
      if (key !== selected && !byModel.has(key)) byModel.set(key, item);
    }
    if (byModel.size > MAX_EXTRA_MODELS) fail('INVALID_SETTINGS');
    return { version: 2, config, models: [...byModel.values()], aliases };
  }
  // Native provider saves replace only the explicitly selected address, newest first.
  const providers = previous?.providers ?? (previous ? [previous.config] : []);
  const others = providers.filter(item => item.baseUrl !== config.baseUrl);
  return others.length ? { version: 2, providers: [config, ...others], aliases }
    : { version: 1, config, aliases };
}

function removedDocument(previous, targetUrl) {
  if (!previous) return null;
  if (previous.providers) {
    const next = previous.providers.filter(item => item.baseUrl !== targetUrl);
    if (next.length === previous.providers.length) return null;
    if (!next.length) return 'EMPTY';
    return next.length > 1 ? { version: 2, providers: next, aliases: previous.aliases }
      : { version: 1, config: next[0], aliases: previous.aliases };
  }
  const all = [previous.config, ...(previous.models ?? [])];
  const remaining = all.filter(item => item.baseUrl !== targetUrl);
  if (remaining.length === all.length) return null;
  if (!remaining.length) return 'EMPTY';
  return remaining.length > 1
    ? { version: 2, config: remaining[0], models: remaining.slice(1), aliases: previous.aliases }
    : { version: 1, config: remaining[0], aliases: previous.aliases };
}

function samePath(left, right) {
  return path.relative(left, right) === '' && path.relative(right, left) === '';
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function prepareDirectory(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\0')) {
    fail('INVALID_SETTINGS');
  }
  const absolute = path.resolve(dir);
  let stat;
  try {
    stat = await fs.lstat(absolute);
  } catch {
    fail('INVALID_SETTINGS');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('INVALID_SETTINGS');
  let real;
  try {
    real = await fs.realpath(absolute);
  } catch {
    fail('INVALID_SETTINGS');
  }
  if (!samePath(absolute, real)) fail('INVALID_SETTINGS');
  return { path: real, identity: stat };
}

async function verifyDirectory(directory) {
  let stat;
  try {
    stat = await fs.lstat(directory.path);
  } catch {
    fail('SETTINGS_STORAGE');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || !sameIdentity(directory.identity, stat)) {
    fail('SETTINGS_STORAGE');
  }
  let real;
  try {
    real = await fs.realpath(directory.path);
  } catch {
    fail('SETTINGS_STORAGE');
  }
  if (!samePath(directory.path, real)) fail('SETTINGS_STORAGE');
}

function profilePath(directory) {
  return path.join(directory.path, PROFILE_FILE);
}

function validateRegularProfileStat(stat) {
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1 || stat.size > MAX_BYTES) {
    fail('SETTINGS_STORAGE');
  }
}

async function readProfileBytes(directory) {
  const file = profilePath(directory);
  let before;
  try {
    before = await fs.lstat(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('SETTINGS_STORAGE');
  }
  validateRegularProfileStat(before);
  let handle;
  try {
    handle = await fs.open(file, OPEN_FLAGS);
    const opened = await handle.stat();
    if (!sameIdentity(before, opened)) fail('SETTINGS_STORAGE');
    validateRegularProfileStat(opened);
    const size = Number(opened.size);
    const buffer = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const result = await handle.read(buffer, offset, size - offset, offset);
      if (result.bytesRead < 1) fail('SETTINGS_STORAGE');
      offset += result.bytesRead;
    }
    const after = await handle.stat();
    if (!sameIdentity(opened, after) || after.size !== size) fail('SETTINGS_STORAGE');
    return buffer;
  } catch (error) {
    preserveStorageError(error);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // The fixed storage error is returned if the read itself failed.
      }
    }
  }
}

function decodeSettings(buffer) {
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  } catch {
    fail('SETTINGS_STORAGE');
  }
  try {
    if (Object.hasOwn(parsed, 'providers')) {
      const { version, providers, aliases } = ownDataSnapshot(parsed, new Set(['version', 'providers', 'aliases']), 3);
      if (version !== 2 || !Array.isArray(providers) || !providers.length) fail('SETTINGS_STORAGE');
      const configs = providers.map(normalizeConfig);
      if (new Set(configs.map(config => config.baseUrl)).size !== configs.length) fail('SETTINGS_STORAGE');
      return { providers: configs, aliases: snapshotAliases(aliases) };
    }
    const { version, ...fields } = parsed;
    if (version !== (Object.hasOwn(fields, 'models') ? 2 : 1)) fail('SETTINGS_STORAGE');
    return snapshotSettings(fields);
  } catch {
    fail('SETTINGS_STORAGE');
  }
}

function enqueue(queue, operation) {
  const result = queue.then(operation, operation);
  return { result, next: result.catch(() => undefined) };
}

export async function openProfileStore(dir) {
  const directory = await prepareDirectory(dir);
  let queue = Promise.resolve();

  function run(operation) {
    const queued = enqueue(queue, operation);
    queue = queued.next;
    return queued.result;
  }

  async function read() {
    await verifyDirectory(directory);
    const bytes = await readProfileBytes(directory);
    return bytes === null ? null : decodeSettings(bytes);
  }

  async function load() {
    const latest = await run(read);
    return latest?.providers ? Object.freeze({ config: latest.providers[0], aliases: latest.aliases }) : latest;
  }

  async function list() {
    return Object.freeze(listProviders(await run(read)));
  }

  async function writeDocument(data) {
    const bytes = Buffer.from(JSON.stringify(data), 'utf8');
    if (bytes.byteLength > MAX_BYTES) fail('INVALID_SETTINGS');
    const file = profilePath(directory);

    const temporary = path.join(
      directory.path,
      `.${PROFILE_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    );
    let handle;
    let created = false;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      created = true;
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, file);
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Cleanup below remains best effort.
        }
      }
      if (created) {
        try {
          await fs.unlink(temporary);
        } catch {
          // Preserve the fixed storage error even when cleanup races.
        }
      }
      preserveStorageError(error);
    }
  }

  async function unlinkProfile() {
    await verifyDirectory(directory);
    const file = profilePath(directory);
    let stat;
    try {
      stat = await fs.lstat(file);
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      fail('SETTINGS_STORAGE');
    }
    validateRegularProfileStat(stat);
    try {
      await fs.unlink(file);
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      fail('SETTINGS_STORAGE');
    }
    return undefined;
  }

  async function save(input) {
    const snapshot = snapshotSettings(input);
    return run(async () => {
      const data = savedDocument(await read(), snapshot);
      await writeDocument(data);
    });
  }

  async function remove(baseUrl) {
    let target;
    try {
      target = normalizeBaseUrl(baseUrl);
    } catch {
      fail('INVALID_SETTINGS');
    }
    return run(async () => {
      const next = removedDocument(await read(), target);
      if (!next) return false;
      if (next === 'EMPTY') {
        await unlinkProfile();
        return true;
      }
      await writeDocument(next);
      return true;
    });
  }

  async function clear() {
    return run(unlinkProfile);
  }

  return Object.freeze({ load, list, save, remove, clear });
}