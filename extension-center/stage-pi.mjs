import {treeDigest} from './tree-digest.mjs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Dedicated worker only. Staging never grants permissions or imports plugin code.
export async function stagePi({ name, version, sdk, staging }) {
  if (typeof name !== 'string' || name.length > 214 || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) ||
      typeof version !== 'string' || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(version)) throw Error('INVALID_EXACT_PACKAGE');
  if (process.env.npm_config_ignore_scripts !== 'true') throw Error('SCRIPTS_NOT_DISABLED');
  await fs.mkdir(staging, { recursive: true });
  const cwd = await fs.mkdtemp(path.join(await fs.realpath(staging), 'pkg-'));
  try {
    const agentDir = path.join(cwd, 'agent');
    const pm = new sdk.DefaultPackageManager({ cwd, agentDir, settingsManager: sdk.SettingsManager.inMemory(), commandOutput: 'pipe' });
    const source = `npm:${name}@${version}`;
    await pm.installAndPersist(source);
    const npm = path.join(agentDir, 'npm');
    const key = `node_modules/${name}`;
    const root = await fs.realpath(await pm.getInstalledPath(source));
    if (path.relative(path.join(npm, key), root)) throw Error('INVALID_ROOT');
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
    const lock = await fs.readFile(path.join(npm, 'package-lock.json'));
    const item = JSON.parse(lock).packages?.[key];
    if (manifest.name !== name || manifest.version !== version || item?.version !== version || !item.integrity) throw Error('PACKAGE_MISMATCH');
    const entries = [];
    for (const ext of (await pm.resolve()).extensions) {
      const rel = path.relative(root, await fs.realpath(ext.path));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('INVALID_EXTENSION_PATH');
      entries.push(rel);
    }
    if (!entries.length) throw Error('NO_EXTENSIONS');
    return { cwd, source, entries, treeHash: await treeDigest(cwd), integrity: item.integrity, lockHash: createHash('sha256').update(lock).digest('hex') };
  } catch (error) {
    await fs.rm(cwd, { recursive: true, force: true });
    throw error;
  }
}
