#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const DIGEST_RE = /^[a-f0-9]{64}$/;
export const PLUGIN_FILES = Object.freeze(['package.json', 'index.mjs']);
export const GRANTS_FILENAME = 'plugin-grants.json';
export const PLUGINS_DIRNAME = 'plugins';
export const QUARANTINE_DIRNAME = 'quarantine';

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function computePluginDigest(packageJsonBytes, indexMjsBytes) {
  if (!Buffer.isBuffer(packageJsonBytes) && !(packageJsonBytes instanceof Uint8Array)) {
    throw new TypeError('packageJsonBytes must be a Buffer or Uint8Array');
  }
  if (!Buffer.isBuffer(indexMjsBytes) && !(indexMjsBytes instanceof Uint8Array)) {
    throw new TypeError('indexMjsBytes must be a Buffer or Uint8Array');
  }
  return crypto
    .createHash('sha256')
    .update(packageJsonBytes)
    .update(indexMjsBytes)
    .digest('hex');
}

export function assertValidPluginId(id) {
  if (typeof id !== 'string' || !PLUGIN_ID_RE.test(id)) {
    throw new Error(`Invalid plugin id "${id}": must match ${PLUGIN_ID_RE}`);
  }
}

export function assertValidAgentId(agentId) {
  if (
    typeof agentId !== 'string' ||
    agentId.length === 0 ||
    agentId.trim() !== agentId ||
    /[\r\n\0]/.test(agentId)
  ) {
    throw new Error(`Invalid agentId "${agentId}": must be a non-empty trimmed string without control characters`);
  }
}

export function validateManifest(packageJsonBytes, expectedId) {
  let text;
  try {
    text = UTF8_DECODER.decode(packageJsonBytes);
  } catch {
    throw new Error('package.json is not valid UTF-8');
  }

  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (err) {
    throw new Error(`package.json is not valid JSON: ${err.message}`);
  }

  if (!isPlainObject(manifest)) {
    throw new Error('package.json root must be a JSON object');
  }
  assertValidPluginId(manifest.name);
  if (expectedId !== undefined && manifest.name !== expectedId) {
    throw new Error(`Manifest name "${manifest.name}" does not match installed id "${expectedId}"`);
  }
  if (typeof manifest.version !== 'string' || manifest.version.trim().length === 0) {
    throw new Error('package.json version must be a non-empty string');
  }
  if (manifest.pi !== undefined) {
    if (manifest.vcpLite !== undefined || !Array.isArray(manifest.pi?.extensions) ||
        manifest.pi.extensions.length !== 1 || manifest.pi.extensions[0] !== './index.ts')
      throw new Error('Only a single trusted Pi extension ./index.ts is supported');
    return manifest;
  }
  if (!isPlainObject(manifest.vcpLite)) {
    throw new Error('package.json must contain a vcpLite object');
  }
  if (manifest.vcpLite.apiVersion !== 1) {
    throw new Error(`Unsupported vcpLite.apiVersion: ${manifest.vcpLite.apiVersion} (expected 1)`);
  }
  if (!Array.isArray(manifest.vcpLite.tools) || manifest.vcpLite.tools.length === 0) {
    throw new Error('vcpLite.tools must be a non-empty array');
  }

  const seenTools = new Set();
  for (const [i, tool] of manifest.vcpLite.tools.entries()) {
    if (!isPlainObject(tool)) {
      throw new Error(`vcpLite.tools[${i}] must be an object`);
    }
    if (typeof tool.name !== 'string' || !TOOL_NAME_RE.test(tool.name)) {
      throw new Error(`vcpLite.tools[${i}].name "${tool.name}" must match ${TOOL_NAME_RE}`);
    }
    if (seenTools.has(tool.name)) {
      throw new Error(`Duplicate tool name "${tool.name}" in vcpLite.tools`);
    }
    seenTools.add(tool.name);
    if (typeof tool.description !== 'string' || tool.description.trim().length === 0) {
      throw new Error(`vcpLite.tools[${i}].description must be a non-empty string`);
    }
    if (!isPlainObject(tool.parameters) || tool.parameters.type !== 'object') {
      throw new Error(`vcpLite.tools[${i}].parameters must be a JSON Schema object with type "object"`);
    }
    if (tool.parameters.properties !== undefined && !isPlainObject(tool.parameters.properties)) {
      throw new Error(`vcpLite.tools[${i}].parameters.properties must be an object when provided`);
    }
    if (
      tool.parameters.required !== undefined &&
      (!Array.isArray(tool.parameters.required) ||
        !tool.parameters.required.every((item) => typeof item === 'string'))
    ) {
      throw new Error(`vcpLite.tools[${i}].parameters.required must be an array of strings when provided`);
    }
  }

  return manifest;
}

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

export function validateIndexSource(indexMjsBytes) {
  let source;
  try {
    source = UTF8_DECODER.decode(indexMjsBytes);
  } catch {
    throw new Error('index.mjs is not valid UTF-8');
  }
  const stripped = stripJsComments(source);
  const relativePatterns = [
    /(?:^|[\s;])(?:import|export)\b[^;]*?\bfrom\s*['"]\.\.?(?:\/|\\)/,
    /(?:^|[\s;])import\s*['"]\.\.?(?:\/|\\)/,
    /\bimport\s*\(\s*['"]\.\.?(?:\/|\\)/,
    /\brequire\s*\(\s*['"]\.\.?(?:\/|\\)/,
  ];
  for (const pattern of relativePatterns) {
    if (pattern.test(stripped)) {
      throw new Error('index.mjs must not contain relative dependencies');
    }
  }
  if (!/\bexport\b[\s\S]*?\bexecute\b/.test(stripped)) {
    throw new Error('index.mjs must export execute(name, args, signal)');
  }
}

async function tryLstat(targetPath) {
  try {
    return await fs.lstat(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function assertRealDirectory(dirPath, label) {
  const stat = await tryLstat(dirPath);
  if (!stat) {
    throw new Error(`${label} does not exist: ${dirPath}`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Links are forbidden: ${label} is a symlink or junction: ${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} is not a directory: ${dirPath}`);
  }
  return stat;
}

async function ensureRealDirectory(dirPath, label) {
  const stat = await tryLstat(dirPath);
  if (!stat) {
    await fs.mkdir(dirPath, { recursive: true });
    return assertRealDirectory(dirPath, label);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Links are forbidden: ${label} is a symlink or junction: ${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} is not a directory: ${dirPath}`);
  }
  return stat;
}

async function readRealFileBytes(filePath, label) {
  const stat = await tryLstat(filePath);
  if (!stat) {
    throw new Error(`Missing required file (${label}): ${filePath}`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Links are forbidden: ${label} is a symlink: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} is not a regular file: ${filePath}`);
  }
  if (typeof stat.nlink === 'number' && stat.nlink > 1) {
    throw new Error(`Links are forbidden: ${label} is a hard link (nlink=${stat.nlink}): ${filePath}`);
  }
  return fs.readFile(filePath);
}

async function readPluginBundle(pluginDir, expectedId) {
  await assertRealDirectory(pluginDir, `plugin directory (${expectedId ?? path.basename(pluginDir)})`);
  const pkgBytes = await readRealFileBytes(path.join(pluginDir, 'package.json'), 'package.json');
  const manifest = validateManifest(pkgBytes, expectedId);
  const entry = manifest.pi ? 'index.ts' : 'index.mjs';
  const idxBytes = await readRealFileBytes(path.join(pluginDir, entry), entry);
  if (!manifest.pi) validateIndexSource(idxBytes);
  const digest = computePluginDigest(pkgBytes, idxBytes);
  return { pkgBytes, idxBytes, manifest, digest };
}

function grantsPathFor(rootDir) {
  return path.join(rootDir, GRANTS_FILENAME);
}

export async function readGrants(rootDir) {
  const filePath = grantsPathFor(rootDir);
  const stat = await tryLstat(filePath);
  if (!stat) {
    return { exists: false, grants: [] };
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Links are forbidden: ${GRANTS_FILENAME} is a symlink: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${GRANTS_FILENAME} is not a regular file: ${filePath}`);
  }
  if (typeof stat.nlink === 'number' && stat.nlink > 1) {
    throw new Error(`Links are forbidden: ${GRANTS_FILENAME} is a hard link (nlink=${stat.nlink}): ${filePath}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid ${GRANTS_FILENAME}: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${GRANTS_FILENAME} must contain a JSON array`);
  }
  const grants = parsed.map((entry, idx) => {
    if (!isPlainObject(entry)) {
      throw new Error(`${GRANTS_FILENAME}[${idx}] must be an object`);
    }
    assertValidPluginId(entry.id);
    assertValidAgentId(entry.agentId);
    if (typeof entry.digest !== 'string' || !DIGEST_RE.test(entry.digest)) {
      throw new Error(`${GRANTS_FILENAME}[${idx}].digest must be a 64-char lowercase hex sha256`);
    }
    return { id: entry.id, agentId: entry.agentId, digest: entry.digest };
  });
  return { exists: true, grants };
}

export async function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  await ensureRealDirectory(dir, 'parent directory');

  const existing = await tryLstat(filePath);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Links are forbidden: target is a symlink: ${filePath}`);
    }
    if (!existing.isFile()) {
      throw new Error(`Target is not a regular file: ${filePath}`);
    }
    if (typeof existing.nlink === 'number' && existing.nlink > 1) {
      throw new Error(`Links are forbidden: target is a hard link (nlink=${existing.nlink}): ${filePath}`);
    }
  }

  const payload = JSON.stringify(value, null, 2) + '\n';
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let fh;
  try {
    fh = await fs.open(tmpPath, 'wx', 0o600);
    await fh.writeFile(payload, 'utf8');
    await fh.sync();
    await fh.close();
    fh = undefined;
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function installPlugin(rootDir, srcDir) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedSrc = path.resolve(srcDir);

  const { pkgBytes, idxBytes, manifest, digest } = await readPluginBundle(resolvedSrc);
  const id = manifest.name;

  await ensureRealDirectory(resolvedRoot, 'ROOT');
  const pluginsDir = path.join(resolvedRoot, PLUGINS_DIRNAME);
  await ensureRealDirectory(pluginsDir, 'ROOT/plugins');

  const destDir = path.join(pluginsDir, id);
  const existingDest = await tryLstat(destDir);
  if (existingDest) {
    if (existingDest.isSymbolicLink()) {
      throw new Error(`Links are forbidden: destination already exists as a link: ${destDir}`);
    }
    throw new Error(`Plugin "${id}" is already installed at ${destDir}; uninstall first`);
  }

  const stageDir = path.join(pluginsDir, `.tmp-${id}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.mkdir(stageDir, { mode: 0o700 });
    await fs.writeFile(path.join(stageDir, 'package.json'), pkgBytes, { flag: 'wx', mode: 0o600 });
    await fs.writeFile(path.join(stageDir, manifest.pi ? 'index.ts' : 'index.mjs'), idxBytes, { flag: 'wx', mode: 0o600 });
    await fs.rename(stageDir, destDir);
  } catch (err) {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  return {
    ok: true,
    action: 'install',
    id,
    version: manifest.version,
    digest,
    path: destDir,
    grants: [],
  };
}

export async function enablePlugin(rootDir, id, agentId) {
  const resolvedRoot = path.resolve(rootDir);
  assertValidPluginId(id);
  assertValidAgentId(agentId);

  await assertRealDirectory(resolvedRoot, 'ROOT');
  const pluginsDir = path.join(resolvedRoot, PLUGINS_DIRNAME);
  await assertRealDirectory(pluginsDir, 'ROOT/plugins');

  const pluginDir = path.join(pluginsDir, id);
  const { digest } = await readPluginBundle(pluginDir, id);

  const { grants } = await readGrants(resolvedRoot);
  const nextGrants = grants.filter((g) => !(g.id === id && g.agentId === agentId));
  nextGrants.push({ id, agentId, digest });

  await writeJsonAtomic(grantsPathFor(resolvedRoot), nextGrants);

  return {
    ok: true,
    action: 'enable',
    id,
    agentId,
    digest,
  };
}

export async function disablePlugin(rootDir, id, agentId) {
  const resolvedRoot = path.resolve(rootDir);
  assertValidPluginId(id);
  assertValidAgentId(agentId);

  const { exists, grants } = await readGrants(resolvedRoot);
  const nextGrants = grants.filter((g) => !(g.id === id && g.agentId === agentId));
  const removed = grants.length - nextGrants.length;

  if (exists && removed > 0) {
    await writeJsonAtomic(grantsPathFor(resolvedRoot), nextGrants);
  }

  return {
    ok: true,
    action: 'disable',
    id,
    agentId,
    removed,
  };
}

export async function listPlugins(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const rootStat = await tryLstat(resolvedRoot);
  if (!rootStat) {
    return { ok: true, action: 'list', plugins: [], grants: [] };
  }
  await assertRealDirectory(resolvedRoot, 'ROOT');

  const { grants } = await readGrants(resolvedRoot);
  const pluginsDir = path.join(resolvedRoot, PLUGINS_DIRNAME);
  const pluginsStat = await tryLstat(pluginsDir);
  const plugins = [];

  if (pluginsStat) {
    await assertRealDirectory(pluginsDir, 'ROOT/plugins');
    const entries = await fs.readdir(pluginsDir);
    entries.sort();

    for (const entryName of entries) {
      if (entryName.startsWith('.tmp-')) continue;
      const entryPath = path.join(pluginsDir, entryName);
      const matchingGrants = grants.filter((g) => g.id === entryName);
      try {
        assertValidPluginId(entryName);
        const { manifest, digest } = await readPluginBundle(entryPath, entryName);
        plugins.push({
          id: entryName,
          version: manifest.version,
          apiVersion: manifest.pi ? 'pi' : manifest.vcpLite.apiVersion,
          tools: manifest.pi ? [] : manifest.vcpLite.tools.map((t) => t.name),
          digest,
          grants: matchingGrants.map((g) => ({
            agentId: g.agentId,
            digest: g.digest,
            matches: g.digest === digest,
          })),
        });
      } catch (err) {
        plugins.push({
          id: entryName,
          error: err.message,
          grants: matchingGrants.map((g) => ({
            agentId: g.agentId,
            digest: g.digest,
            matches: false,
          })),
        });
      }
    }
  }

  return {
    ok: true,
    action: 'list',
    plugins,
    grants,
  };
}

export async function uninstallPlugin(rootDir, id) {
  const resolvedRoot = path.resolve(rootDir);
  assertValidPluginId(id);

  await assertRealDirectory(resolvedRoot, 'ROOT');
  const pluginsDir = path.join(resolvedRoot, PLUGINS_DIRNAME);
  await assertRealDirectory(pluginsDir, 'ROOT/plugins');

  const pluginDir = path.join(pluginsDir, id);
  await assertRealDirectory(pluginDir, `plugin directory (${id})`);

  const quarantineDir = path.join(resolvedRoot, QUARANTINE_DIRNAME);
  await ensureRealDirectory(quarantineDir, 'ROOT/quarantine');

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantinedTo = path.join(quarantineDir, `${id}-${stamp}-${crypto.randomBytes(4).toString('hex')}`);
  await fs.rename(pluginDir, quarantinedTo);

  const { exists, grants } = await readGrants(resolvedRoot);
  const nextGrants = grants.filter((g) => g.id !== id);
  const removedGrants = grants.length - nextGrants.length;
  if (exists && removedGrants > 0) {
    await writeJsonAtomic(grantsPathFor(resolvedRoot), nextGrants);
  }

  return {
    ok: true,
    action: 'uninstall',
    id,
    quarantinedTo,
    removedGrants,
  };
}

function usageError(message) {
  const usage =
    'Usage: node cli.mjs ROOT install SRC | enable ID AGENT | disable ID AGENT | list | uninstall ID';
  return new Error(message ? `${message}\n${usage}` : usage);
}

export async function runCli(argv) {
  if (argv.length < 2) {
    throw usageError('Missing ROOT or command.');
  }
  const [rootDir, command, ...rest] = argv;
  if (!rootDir) {
    throw usageError('ROOT must be a non-empty path.');
  }

  switch (command) {
    case 'install':
      if (rest.length !== 1) throw usageError('install expects exactly 1 argument: SRC');
      return installPlugin(rootDir, rest[0]);
    case 'enable':
      if (rest.length !== 2) throw usageError('enable expects exactly 2 arguments: ID AGENT');
      return enablePlugin(rootDir, rest[0], rest[1]);
    case 'disable':
      if (rest.length !== 2) throw usageError('disable expects exactly 2 arguments: ID AGENT');
      return disablePlugin(rootDir, rest[0], rest[1]);
    case 'list':
      if (rest.length !== 0) throw usageError('list expects no extra arguments');
      return listPlugins(rootDir);
    case 'uninstall':
      if (rest.length !== 1) throw usageError('uninstall expects exactly 1 argument: ID');
      return uninstallPlugin(rootDir, rest[0]);
    default:
      throw usageError(`Unknown command: ${command}`);
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runCli(process.argv.slice(2))
    .then((result) => {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    })
    .catch((err) => {
      process.stderr.write(`${err?.message ?? String(err)}\n`);
      process.exitCode = 1;
    });
}
