import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(HERE, 'cli.mjs');
const DEMO_DIR = path.join(HERE, 'demo');

function runCliProc(args) {
  const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(stdout);
}

function runCliExpectFail(args) {
  try {
    execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    assert.notEqual(err.status, 0);
    return String(err.stderr || err.message);
  }
  assert.fail(`Expected CLI to fail for args: ${args.join(' ')}`);
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcplite-plugins-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function writePlugin(dir, pkg, indexSource) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  await fs.writeFile(path.join(dir, 'index.mjs'), indexSource, 'utf8');
}

function expectedDigest(pkgBytes, idxBytes) {
  return crypto.createHash('sha256').update(pkgBytes).update(idxBytes).digest('hex');
}

test('full lifecycle: install (no grants), enable, idempotency, disable, tamper check, uninstall to quarantine', async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, 'root');
    const pkgRaw = await fs.readFile(path.join(DEMO_DIR, 'package.json'));
    const idxRaw = await fs.readFile(path.join(DEMO_DIR, 'index.mjs'));
    const wantDigest = expectedDigest(pkgRaw, idxRaw);

    // install copies only two files and leaves grants empty by default
    const installRes = runCliProc([root, 'install', DEMO_DIR]);
    assert.equal(installRes.ok, true);
    assert.equal(installRes.id, 'demo');
    assert.equal(installRes.digest, wantDigest);
    assert.deepEqual(installRes.grants, []);

    const installedFiles = (await fs.readdir(path.join(root, 'plugins', 'demo'))).sort();
    assert.deepEqual(installedFiles, ['index.mjs', 'package.json']);
    assert.deepEqual(await fs.readFile(path.join(root, 'plugins', 'demo', 'package.json')), pkgRaw);
    assert.deepEqual(await fs.readFile(path.join(root, 'plugins', 'demo', 'index.mjs')), idxRaw);
    await assert.rejects(fs.lstat(path.join(root, 'plugin-grants.json')), { code: 'ENOENT' });

    // duplicate install rejected
    runCliExpectFail([root, 'install', DEMO_DIR]);

    // list shows demo with zero grants
    const list1 = runCliProc([root, 'list']);
    assert.equal(list1.plugins.length, 1);
    assert.equal(list1.plugins[0].id, 'demo');
    assert.equal(list1.plugins[0].version, '1.0.0');
    assert.equal(list1.plugins[0].apiVersion, 1);
    assert.deepEqual(list1.plugins[0].tools, ['demo_reverse']);
    assert.equal(list1.plugins[0].digest, wantDigest);
    assert.deepEqual(list1.plugins[0].grants, []);
    assert.deepEqual(list1.grants, []);

    // enable for Nova (twice to verify idempotency) and Xi
    const en1 = runCliProc([root, 'enable', 'demo', 'Nova']);
    assert.equal(en1.digest, wantDigest);
    runCliProc([root, 'enable', 'demo', 'Nova']);
    runCliProc([root, 'enable', 'demo', 'Xi']);

    const grantsAfterEnable = JSON.parse(await fs.readFile(path.join(root, 'plugin-grants.json'), 'utf8'));
    assert.deepEqual(grantsAfterEnable, [
      { id: 'demo', agentId: 'Nova', digest: wantDigest },
      { id: 'demo', agentId: 'Xi', digest: wantDigest },
    ]);

    // no atomic temp residue in root
    const rootEntries = await fs.readdir(root);
    assert.equal(rootEntries.some((name) => name.includes('.tmp-')), false);

    // disable Nova keeps Xi
    const dis = runCliProc([root, 'disable', 'demo', 'Nova']);
    assert.equal(dis.removed, 1);
    const grantsAfterDisable = JSON.parse(await fs.readFile(path.join(root, 'plugin-grants.json'), 'utf8'));
    assert.deepEqual(grantsAfterDisable, [{ id: 'demo', agentId: 'Xi', digest: wantDigest }]);

    // tamper detection in list
    const installedIdx = path.join(root, 'plugins', 'demo', 'index.mjs');
    const originalIdx = await fs.readFile(installedIdx);
    await fs.writeFile(installedIdx, Buffer.concat([originalIdx, Buffer.from('\n// tampered\n')]));
    const listTampered = runCliProc([root, 'list']);
    assert.equal(listTampered.plugins[0].grants[0].matches, false);
    assert.notEqual(listTampered.plugins[0].digest, wantDigest);
    await fs.writeFile(installedIdx, originalIdx);

    // uninstall moves to quarantine and clears grants
    const un = runCliProc([root, 'uninstall', 'demo']);
    assert.equal(un.ok, true);
    assert.equal(un.removedGrants, 1);
    await assert.rejects(fs.lstat(path.join(root, 'plugins', 'demo')), { code: 'ENOENT' });
    const qFiles = (await fs.readdir(un.quarantinedTo)).sort();
    assert.deepEqual(qFiles, ['index.mjs', 'package.json']);
    const grantsAfterUninstall = JSON.parse(await fs.readFile(path.join(root, 'plugin-grants.json'), 'utf8'));
    assert.deepEqual(grantsAfterUninstall, []);

    // reinstall + uninstall again creates second quarantine folder
    runCliProc([root, 'install', DEMO_DIR]);
    const un2 = runCliProc([root, 'uninstall', 'demo']);
    assert.notEqual(un2.quarantinedTo, un.quarantinedTo);
    assert.equal((await fs.readdir(path.join(root, 'quarantine'))).length, 2);
  });
});

test('install copies only package.json and index.mjs even when SRC has extra files', async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, 'root');
    const src = path.join(tmp, 'src');
    await writePlugin(
      src,
      {
        name: 'extra-test',
        version: '0.1.0',
        vcpLite: {
          apiVersion: 1,
          tools: [{ name: 'echo_one', description: 'Echo', parameters: { type: 'object' } }],
        },
      },
      'export async function execute() { return "ok"; }\n',
    );
    await fs.writeFile(path.join(src, 'secret.txt'), 'do-not-copy', 'utf8');

    runCliProc([root, 'install', src]);
    const files = (await fs.readdir(path.join(root, 'plugins', 'extra-test'))).sort();
    assert.deepEqual(files, ['index.mjs', 'package.json']);
  });
});

test('rejects symlinks/junctions and hard links', async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, 'root');
    const realSrc = path.join(tmp, 'real-src');
    await fs.cp(DEMO_DIR, realSrc, { recursive: true });

    // junction SRC rejected on install (works unprivileged on Windows)
    const linkSrc = path.join(tmp, 'link-src');
    await fs.symlink(realSrc, linkSrc, 'junction');
    const errSrc = runCliExpectFail([root, 'install', linkSrc]);
    assert.match(errSrc, /link|symlink|junction/i);

    // hard link source file rejected on install
    const hlSrc = path.join(tmp, 'hardlink-src');
    await fs.mkdir(hlSrc, { recursive: true });
    await fs.copyFile(path.join(realSrc, 'package.json'), path.join(hlSrc, 'package.json'));
    await fs.link(path.join(realSrc, 'index.mjs'), path.join(hlSrc, 'index.mjs'));
    const errHl = runCliExpectFail([root, 'install', hlSrc]);
    assert.match(errHl, /link|hard link/i);

    // junction inside ROOT/plugins rejected by enable/list/uninstall
    const pluginsDir = path.join(root, 'plugins');
    await fs.mkdir(pluginsDir, { recursive: true });
    await fs.symlink(realSrc, path.join(pluginsDir, 'demo'), 'junction');
    assert.match(runCliExpectFail([root, 'enable', 'demo', 'Nova']), /link|symlink|junction/i);
    assert.match(runCliExpectFail([root, 'uninstall', 'demo']), /link|symlink|junction/i);
    const listRes = runCliProc([root, 'list']);
    assert.match(listRes.plugins[0].error, /link|symlink|junction/i);

    // hard-linked plugin-grants.json rejected
    const root2 = path.join(tmp, 'root2');
    runCliProc([root2, 'install', DEMO_DIR]);
    const decoy = path.join(tmp, 'decoy-grants.json');
    await fs.writeFile(decoy, '[]\n', 'utf8');
    await fs.link(decoy, path.join(root2, 'plugin-grants.json'));
    assert.match(runCliExpectFail([root2, 'enable', 'demo', 'Nova']), /link|hard link/i);
  });
});

test('rejects invalid manifest, id, relative deps, and corrupted grants file', async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, 'root');
    const validIndex = 'export async function execute() { return "ok"; }\n';

    const cases = [
      {
        dir: 'bad-id-upper',
        pkg: {
          name: 'BadName',
          version: '1.0.0',
          vcpLite: { apiVersion: 1, tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }] },
        },
        idx: validIndex,
      },
      {
        dir: 'bad-id-len',
        pkg: {
          name: 'a' + 'b'.repeat(32),
          version: '1.0.0',
          vcpLite: { apiVersion: 1, tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }] },
        },
        idx: validIndex,
      },
      {
        dir: 'bad-api',
        pkg: {
          name: 'good-id',
          version: '1.0.0',
          vcpLite: { apiVersion: 2, tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }] },
        },
        idx: validIndex,
      },
      {
        dir: 'bad-schema',
        pkg: {
          name: 'good-schema',
          version: '1.0.0',
          vcpLite: { apiVersion: 1, tools: [{ name: 't', description: 'd', parameters: { type: 'string' } }] },
        },
        idx: validIndex,
      },
      {
        dir: 'bad-rel-import',
        pkg: {
          name: 'rel-dep',
          version: '1.0.0',
          vcpLite: { apiVersion: 1, tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }] },
        },
        idx: "import x from './helper.mjs';\nexport async function execute() { return String(x); }\n",
      },
      {
        dir: 'missing-export',
        pkg: {
          name: 'no-exec',
          version: '1.0.0',
          vcpLite: { apiVersion: 1, tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }] },
        },
        idx: 'export const foo = 1;\n',
      },
    ];

    for (const c of cases) {
      const src = path.join(tmp, c.dir);
      await writePlugin(src, c.pkg, c.idx);
      runCliExpectFail([root, 'install', src]);
    }

    // corrupted plugin-grants.json fails loudly without overwriting
    const root2 = path.join(tmp, 'root2');
    runCliProc([root2, 'install', DEMO_DIR]);
    const grantsFile = path.join(root2, 'plugin-grants.json');
    await fs.writeFile(grantsFile, '{not-json', 'utf8');
    runCliExpectFail([root2, 'enable', 'demo', 'Nova']);
    assert.equal(await fs.readFile(grantsFile, 'utf8'), '{not-json');
  });
});

test('demo plugin executes cleanly with no relative dependencies', async () => {
  const src = await fs.readFile(path.join(DEMO_DIR, 'index.mjs'), 'utf8');
  assert.equal(/\bfrom\s*['"]\.\.?[/\\]|\brequire\s*\(|\bimport\s*\(/.test(src), false);

  const mod = await import(pathToFileURL(path.join(DEMO_DIR, 'index.mjs')).href);
  assert.equal(typeof mod.execute, 'function');
  assert.equal(await mod.execute('demo_reverse', { text: 'hello🚀' }), '🚀olleh');

  const controller = new AbortController();
  controller.abort(new Error('stopped'));
  await assert.rejects(mod.execute('demo_reverse', { text: 'abc' }, controller.signal), /stopped/);
  await assert.rejects(mod.execute('unknown_tool', { text: 'abc' }), /Unknown tool/);
  await assert.rejects(mod.execute('demo_reverse', { text: 123 }), TypeError);
});

import { localReaders } from '../../../modules/fold/native/local-plugins.mjs';
test('CLI to desktop: agent scope, collision, stale reference and changed bytes', async () => {
  await withTempDir(async tmp => {
    const root = path.join(tmp, 'root');
    const readers = () => localReaders(root, 'Nova');
    runCliProc([root, 'install', DEMO_DIR]);
    assert.deepEqual(readers(), []);
    runCliProc([root, 'enable', 'demo', 'Nova']);
    assert.deepEqual(localReaders(root, 'Xi'), []);
    const [reader] = readers();
    assert.equal(reader.name, 'plugin_demo_reverse');
    const invoke = () => reader.read({text:'abc'}, new AbortController().signal);
    assert.equal(await invoke(), 'cba');
    runCliProc([root, 'disable', 'demo', 'Nova']);
    await assert.rejects(invoke, /PLUGIN_REVOKED/);
    runCliProc([root, 'enable', 'demo', 'Nova']);
    assert.deepEqual(localReaders(root, 'Nova', [reader]), []);
    await fs.appendFile(path.join(root,'plugins','demo','index.mjs'), '\n// changed');
    await assert.rejects(invoke, /PLUGIN_CHANGED/);
    assert.deepEqual(readers(), []);
  });
});
