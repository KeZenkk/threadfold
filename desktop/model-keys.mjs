import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Main process only. The public profile must never contain a key, even encrypted.
export function modelKeys(root, safeStorage) {
  const file = baseUrl => join(root, `model-${createHash('sha256').update(baseUrl).digest('hex')}.key`);
  function available() {
    return safeStorage.isEncryptionAvailable() &&
      (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
  }
  async function list(providers) {
    if (!available() || !providers.length) return [];
    let entries;
    try {
      entries = await readdir(root);
    } catch {
      return [];
    }
    const names = new Set(entries.map(name => join(root, name)));
    const ready = [];
    for (const { baseUrl } of providers) {
      if (!names.has(file(baseUrl))) continue;
      try {
        await load(baseUrl);
        ready.push(baseUrl);
      } catch { /* Corrupt or foreign-machine ciphertext is not a usable key. */ }
    }
    return ready;
  }
  async function load(baseUrl) {
    try {
      if (!available()) throw new Error('LOCKED');
      const stored = JSON.parse(safeStorage.decryptString(await readFile(file(baseUrl))));
      if (stored.baseUrl === baseUrl && typeof stored.key === 'string' && stored.key) return stored.key;
    } catch { /* Never expose OS errors, ciphertext or decrypted data to IPC. */ }
    throw new Error('KEY_UNAVAILABLE');
  }
  async function save(baseUrl, key) {
    if (!available()) throw new Error('KEY_UNAVAILABLE');
    const bytes = safeStorage.encryptString(JSON.stringify({ baseUrl, key }));
    const dest = file(baseUrl);
    const temp = `${dest}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
      await rename(temp, dest);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }
  const forget = baseUrl => rm(file(baseUrl), { force: true });
  return { available, list, load, save, forget };
}
