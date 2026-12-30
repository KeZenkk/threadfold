import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeBaseUrl, validateApiKey } from '../runtime/model-profile.mjs';

export const SAVED_KEY_MASK = '__FOLD_SAVED_KEY__';

export function normalizeOriginToBaseUrl(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return null;
  const candidate = /\/v1\/?$/i.test(trimmed) ? trimmed : `${trimmed.replace(/\/+$/, '')}/v1`;
  try {
    return normalizeBaseUrl(candidate);
  } catch {
    return null;
  }
}

export function isEncryptionUsable(safeStorage) {
  return Boolean(
    safeStorage &&
    typeof safeStorage.isEncryptionAvailable === 'function' &&
    safeStorage.isEncryptionAvailable() === true &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend?.() !== 'basic_text')
  );
}

// Main-process encrypted credential store (adapted from threadfold/desktop/model-keys.mjs).
// Plaintext keys never touch settings.json or renderer IPC responses.
export function createModelKeyStore(root, safeStorage) {
  const dir = join(root, 'fold-keys');
  const modelFile = baseUrl => join(dir, `model-${createHash('sha256').update(baseUrl).digest('hex')}.key`);
  const toolFile = slot => join(dir, `tool-${slot}.key`);
  const epochFile = join(dir, 'epoch.json');

  async function ensureDir() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  async function writeAtomic(dest, bytes) {
    await ensureDir();
    const temp = `${dest}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
      await rename(temp, dest);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function readEpoch() {
    try {
      const parsed = JSON.parse(await readFile(epochFile, 'utf8'));
      if (Number.isSafeInteger(parsed?.epoch) && parsed.epoch >= 1) return parsed.epoch;
    } catch { /* default epoch 1 */ }
    return 1;
  }

  async function bumpEpoch() {
    const next = (await readEpoch()) + 1;
    await writeAtomic(epochFile, Buffer.from(JSON.stringify({ epoch: next, updatedAt: Date.now() }), 'utf8'));
    return next;
  }

  async function loadByBaseUrl(baseUrl) {
    if (!baseUrl || !isEncryptionUsable(safeStorage)) return null;
    try {
      const raw = await readFile(modelFile(baseUrl));
      const stored = JSON.parse(safeStorage.decryptString(raw));
      if (stored?.baseUrl === baseUrl && typeof stored.key === 'string' && stored.key) {
        return validateApiKey(stored.key);
      }
    } catch { /* Missing, corrupt, or foreign-machine ciphertext */ }
    return null;
  }

  async function loadForServerUrl(serverUrl) {
    const baseUrl = normalizeOriginToBaseUrl(serverUrl);
    return baseUrl ? loadByBaseUrl(baseUrl) : null;
  }

  async function saveForServerUrl(serverUrl, rawKey) {
    const baseUrl = normalizeOriginToBaseUrl(serverUrl);
    if (!baseUrl) throw new Error('INVALID_SERVER_URL');
    if (!isEncryptionUsable(safeStorage)) throw new Error('KEY_STORAGE_UNAVAILABLE');
    const key = validateApiKey(String(rawKey).trim());
    const previous = await loadByBaseUrl(baseUrl);
    const bytes = safeStorage.encryptString(JSON.stringify({ baseUrl, key }));
    await writeAtomic(modelFile(baseUrl), bytes);
    if (previous !== key) await bumpEpoch();
    return baseUrl;
  }

  async function forgetForServerUrl(serverUrl) {
    const baseUrl = normalizeOriginToBaseUrl(serverUrl);
    if (!baseUrl) return;
    const existed = await loadByBaseUrl(baseUrl);
    await rm(modelFile(baseUrl), { force: true }).catch(() => {});
    if (existed) await bumpEpoch();
  }

  async function loadToolKey(slot = 'brave-search') {
    if (!isEncryptionUsable(safeStorage)) return null;
    try {
      const raw = await readFile(toolFile(slot));
      const stored = JSON.parse(safeStorage.decryptString(raw));
      if (stored?.slot === slot && typeof stored.key === 'string' && stored.key) {
        return validateApiKey(stored.key);
      }
    } catch { /* Missing or unreadable */ }
    return null;
  }

  async function saveToolKey(slot, rawKey) {
    if (!isEncryptionUsable(safeStorage)) throw new Error('KEY_STORAGE_UNAVAILABLE');
    const key = validateApiKey(String(rawKey).trim());
    const bytes = safeStorage.encryptString(JSON.stringify({ slot, key }));
    await writeAtomic(toolFile(slot), bytes);
  }

  async function forgetToolKey(slot) {
    await rm(toolFile(slot), { force: true }).catch(() => {});
  }

  async function maskSettingsForRenderer(settings) {
    const copy = { ...settings };
    const modelKey = await loadForServerUrl(copy.vcpServerUrl);
    copy.vcpApiKey = modelKey ? SAVED_KEY_MASK : '';
    const braveKey = await loadToolKey('brave-search');
    copy.vcpToolKey = braveKey ? SAVED_KEY_MASK : '';
    return copy;
  }

  async function interceptSettingsSave(settingsToSave, currentSettings = {}) {
    const sanitized = { ...settingsToSave };
    const targetUrl = ('vcpServerUrl' in sanitized ? sanitized.vcpServerUrl : currentSettings.vcpServerUrl) || '';

    if ('vcpApiKey' in sanitized) {
      const incoming = typeof sanitized.vcpApiKey === 'string' ? sanitized.vcpApiKey.trim() : '';
      if (incoming && incoming !== SAVED_KEY_MASK) {
        if (targetUrl) await saveForServerUrl(targetUrl, incoming);
      } else if (incoming === '' && targetUrl) {
        await forgetForServerUrl(targetUrl);
      }
      sanitized.vcpApiKey = '';
    }

    if ('vcpToolKey' in sanitized) {
      const incomingTool = typeof sanitized.vcpToolKey === 'string' ? sanitized.vcpToolKey.trim() : '';
      if (incomingTool && incomingTool !== SAVED_KEY_MASK) {
        await saveToolKey('brave-search', incomingTool);
      } else if (incomingTool === '') {
        await forgetToolKey('brave-search');
      }
      sanitized.vcpToolKey = '';
    }

    return sanitized;
  }

  async function listSavedBaseUrls() {
    if (!isEncryptionUsable(safeStorage)) return [];
    try {
      const files = await readdir(dir);
      const urls = [];
      for (const name of files) {
        if (!/^model-[a-f0-9]{64}\.key$/.test(name)) continue;
        try {
          const parsed = JSON.parse(safeStorage.decryptString(await readFile(join(dir, name))));
          if (typeof parsed?.baseUrl === 'string') urls.push(parsed.baseUrl);
        } catch { /* ignore unreadable */ }
      }
      return urls;
    } catch {
      return [];
    }
  }

  return Object.freeze({
    available: () => isEncryptionUsable(safeStorage),
    normalizeOriginToBaseUrl,
    readEpoch,
    bumpEpoch,
    loadByBaseUrl,
    loadForServerUrl,
    saveForServerUrl,
    forgetForServerUrl,
    loadToolKey,
    saveToolKey,
    forgetToolKey,
    maskSettingsForRenderer,
    interceptSettingsSave,
    listSavedBaseUrls,
  });
}
