import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

// Trusted local modules only. A grant authorizes execution, not a sandbox.
function checked(path, directory = false) {
  const st = lstatSync(path);
  if (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1 || st.size > 1048576)
    throw Error('INVALID_PLUGIN_FILE');
  return directory ? path : readFileSync(path);
}
function grants(root, agentId) {
  if (typeof agentId !== 'string' || !agentId.trim()) return [];
  const rows = JSON.parse(checked(join(root, 'plugin-grants.json')));
  return rows.filter(g => g?.agentId === agentId && typeof g.id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(g.id));
}
function snapshot(root, { id, digest }) {
  const base = checked(join(root, 'plugins'), true);
  const dir = checked(join(base, id), true);
  const pkg = checked(join(dir, 'package.json'));
  const code = checked(join(dir, 'index.mjs'));
  if (createHash('sha256').update(pkg).update(code).digest('hex') !== digest) throw Error('PLUGIN_CHANGED');
  const { name, vcpLite } = JSON.parse(pkg);
  if (name !== id || vcpLite?.apiVersion !== 1 || !Array.isArray(vcpLite.tools)) throw Error('INVALID_PLUGIN');
  return { code, tools: vcpLite.tools };
}
export function localReaders(root, agentId, reserved = []) {
  const seen = new Set(reserved.map(r => r.name));
  const result = [];
  let rows;
  try { rows = grants(root, agentId); } catch { return result; }
  for (const grant of rows) {
    try {
      const { tools } = snapshot(root, grant);
      for (const { name, description, parameters } of tools) {
        if (typeof name !== 'string' || !name.startsWith(grant.id.replaceAll('-', '_') + '_') ||
            !/^[a-z][a-z0-9_]{1,56}$/.test(name) || seen.has(`plugin_${name}`) || typeof description !== 'string' ||
            !description.trim() || parameters?.type !== 'object' || !parameters.properties) continue;
        seen.add(`plugin_${name}`);
        result.push({ pluginDigest: grant.digest, name: `plugin_${name}`, description, parameters, async read(args, signal) {
          signal.throwIfAborted();
          const check = () => {
            if (!grants(root, agentId).some(g => g.id === grant.id && g.digest === grant.digest))
              throw Error('PLUGIN_REVOKED');
            return snapshot(root, grant).code;
          };
          const mod = await import('data:text/javascript;base64,' + check().toString('base64'));
          signal.throwIfAborted();
          check();
          const value = await mod.execute(name, args, signal);
          signal.throwIfAborted();
          if (typeof value !== 'string') throw Error('INVALID_PLUGIN_RESULT');
          return value;
        }});
      }
    } catch { /* Missing or changed packages cannot prevent desktop startup. */ }
  }
  return result;
}

import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

function piBytes(root, agentId, grant) {
  const base = checked(join(root, 'plugins'), true);
  const dir = checked(join(base, grant.id), true);
  const pkg = checked(join(dir, 'package.json'));
  const manifest = JSON.parse(pkg);
  if (manifest.name !== grant.id || manifest.vcpLite !== undefined ||
      JSON.stringify(manifest.pi?.extensions) !== '["./index.ts"]') throw Error('NOT_PI');
  const code = checked(join(dir, 'index.ts'));
  if (createHash('sha256').update(pkg).update(code).digest('hex') !== grant.digest)
    throw Error('PLUGIN_CHANGED');
  if (!grants(root, agentId).some(g => g.id === grant.id && g.digest === grant.digest))
    throw Error('PLUGIN_REVOKED');
  return code;
}

// Trusted single-file extensions only. Never scan the user's Pi home or project.
export async function preparePi(root, agentId) {
  let rows;
  try { rows = grants(root, agentId); } catch { return []; }
  const readers = [];
  const names = new Set();
  for (const grant of rows) {
    let code;
    try { code = piBytes(root, agentId, grant); } catch { continue; }
    const { discoverAndLoadExtensions } = await import('@earendil-works/pi-coding-agent');
    const temp = await mkdtemp(join(tmpdir(), 'fold-pi-'));
    try {
      const entry = join(temp, 'index.ts');
      await writeFile(entry, code, {flag:'wx', mode:0o600});
      piBytes(root, agentId, grant);
      const loaded = await discoverAndLoadExtensions([entry], temp, temp);
      if (loaded.errors.length || loaded.extensions.length !== 1) throw Error('PI_LOAD_FAILED');
      piBytes(root, agentId, grant);
      for (const item of loaded.extensions[0].tools.values()) {
        const def = item.definition ?? item;
        const name = `plugin_${grant.id.replaceAll('-', '_')}_${def.name}`;
        if (!/^plugin_[a-z][a-z0-9_]{1,56}$/.test(name) || names.has(name)) throw Error('INVALID_PI_NAME');
        names.add(name);
        readers.push({name, pluginDigest: grant.digest, pi:true, description:def.description, parameters:def.parameters,
          async read(args, signal, id) {
            signal?.throwIfAborted();
            piBytes(root, agentId, grant);
            return def.execute(id, args, signal);
          }});
      }
    } finally { await rm(temp, {recursive:true, force:true}); }
  }
  return readers;
}
