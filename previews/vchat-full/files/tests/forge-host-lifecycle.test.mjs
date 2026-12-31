import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { computeHostCodeHash, serveWorkspaceForge } from '../modules/fold/forge-host.mjs';

const require = createRequire(import.meta.url);
const { computeForgeHostCodeHash, ensureDesktopForgeHost } = require('../modules/fold/fold-desktop.cjs');
const foldDir = resolve('modules/fold');

async function createMockService(root) {
    const dir = join(root, 'mock-pf');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ProjectForgeService.js'), `
module.exports = {
  initialize() {},
  processToolCall() { return { content: [{ type: 'text', text: 'ok' }], details: { ok: true } }; },
  gui: { listProjects() { return []; } },
};
`);
    return dir;
}

test('desktop and host compute the exact same forge-host code fingerprint', () => {
    const a = computeForgeHostCodeHash(foldDir);
    const b = computeHostCodeHash(foldDir);
    assert.match(a, /^[0-9a-f]{24}$/);
    assert.equal(a, b);
});

test('ensureDesktopForgeHost reuses live same-hash host and spawns --replace-stale when codeHash is missing or outdated', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tf-forge-life-'));
    let sleeper = null;
    let spawnedPid = null;
    t.after(async () => {
        if (sleeper) { try { sleeper.kill(); } catch { /* exited */ } }
        if (spawnedPid) {
            try {
                const cfg = JSON.parse(await readFile(join(root, 'fold-keys', 'forge-profile.json'), 'utf8'));
                const crypto = require('node:crypto');
                const body = JSON.stringify({ nonce: crypto.randomUUID(), time: Date.now() });
                const sig = crypto.createHmac('sha256', cfg.key).update('shutdown:' + body).digest('hex');
                await fetch(`http://127.0.0.1:${cfg.port}/shutdown`, {
                    method: 'POST',
                    body,
                    headers: { 'content-type': 'application/json', 'x-forge': sig },
                    signal: AbortSignal.timeout(3000),
                }).catch(() => {});
            } catch { /* ignore */ }
            const end = Date.now() + 4000;
            while (Date.now() < end) {
                try { process.kill(spawnedPid, 0); } catch { break; }
                await new Promise((r) => setTimeout(r, 60));
            }
            try { process.kill(spawnedPid, 'SIGTERM'); } catch { /* exited */ }
            const end2 = Date.now() + 2000;
            while (Date.now() < end2) {
                try { process.kill(spawnedPid, 0); } catch { break; }
                await new Promise((r) => setTimeout(r, 60));
            }
        }
        await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    });
    const ws = join(root, 'ws');
    const stateDir = join(root, 'forge-state');
    const pfModuleDir = await createMockService(root);
    await mkdir(ws, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await mkdir(join(root, 'fold-keys'), { recursive: true });
    await writeFile(join(root, 'forge-host.json'), JSON.stringify({
        enabled: true,
        serviceDir: pfModuleDir,
        stateDir,
        workspaces: [{ alias: 'demo', path: ws, enabled: true }],
    }));
    await writeFile(join(root, 'fold-keys', 'forge-profile.json'), JSON.stringify({
        version: 2,
        mode: 'profile',
        port: 1,
        key: 'a'.repeat(64),
        replayId: 'b'.repeat(64),
    }));
    const currentHash = computeForgeHostCodeHash(foldDir);
    await writeFile(join(stateDir, 'host.lock'), JSON.stringify({ pid: process.pid, codeHash: currentHash }));

    const reused = ensureDesktopForgeHost(root);
    assert.equal(reused.started, false);
    assert.equal(reused.reused, true);
    assert.equal(reused.pid, process.pid);
    assert.equal(reused.codeHash, currentHash);

    // Simulate a legacy host without codeHash using a harmless sleeper process.
    sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    await writeFile(join(stateDir, 'host.lock'), JSON.stringify({ pid: sleeper.pid }));
    await writeFile(join(root, 'forge-host.json'), JSON.stringify({
        enabled: true,
        serviceDir: pfModuleDir,
        stateDir,
        nodeExecutable: process.execPath,
        workspaces: [{ alias: 'demo', path: ws, enabled: true }],
    }));
    const stale = ensureDesktopForgeHost(root);
    spawnedPid = stale.pid;
    assert.equal(stale.started, true);
    assert.equal(stale.replacedStale, true);
    assert.equal(stale.previousPid, sleeper.pid);
    // Wait until the new host takes over lock with currentHash.
    const deadline = Date.now() + 12000;
    let swapped = null;
    while (Date.now() < deadline) {
        try {
            const lock = JSON.parse(await readFile(join(stateDir, 'host.lock'), 'utf8'));
            if (lock.codeHash === currentHash && lock.pid === stale.pid) {
                swapped = lock;
                break;
            }
        } catch { /* waiting */ }
        await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(swapped, 'new forge-host should replace stale process and write current codeHash');
    // Subsequent ensureDesktopForgeHost must reuse it with zero respawn.
    const second = ensureDesktopForgeHost(root);
    assert.equal(second.started, false);
    assert.equal(second.reused, true);
    assert.equal(second.pid, stale.pid);
});

test('serveWorkspaceForge writes codeHash and gracefully replaces a stale host via signed /shutdown', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tf-forge-swap-'));
    const ws = join(root, 'ws');
    const stateDir = join(root, 'forge-state');
    const pfModuleDir = await createMockService(root);
    await mkdir(ws, { recursive: true });
    let activeHost = null;
    t.after(async () => {
        if (activeHost) await activeHost.close().catch(() => {});
        await rm(root, { recursive: true, force: true, maxRetries: 4 });
    });

    const staleChild = spawn(process.execPath, [
        '--input-type=module',
        '-e',
        `import { serveWorkspaceForge } from ${JSON.stringify(pathToFileURL(resolve('modules/fold/forge-host.mjs')).href)};
         const host = await serveWorkspaceForge({
           serviceDir: ${JSON.stringify(pfModuleDir)},
           workspaces: [{ alias: 'demo', path: ${JSON.stringify(ws)}, enabled: true }],
           dir: ${JSON.stringify(stateDir)},
           root: ${JSON.stringify(root)},
           codeHash: '000000000000000000000000',
         });
         console.log('READY:' + host.port);
         process.once('SIGTERM', () => host.close());`,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { try { staleChild.kill(); } catch { /* exited */ } });

    await new Promise((resolveReady, rejectReady) => {
        let buf = '';
        const timer = setTimeout(() => rejectReady(new Error('stale host timeout: ' + buf)), 15000);
        staleChild.stdout.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            if (buf.includes('READY:')) { clearTimeout(timer); resolveReady(); }
        });
        staleChild.stderr.on('data', (chunk) => { buf += chunk.toString('utf8'); });
        staleChild.once('exit', (code) => { clearTimeout(timer); rejectReady(new Error('stale exited ' + code + ': ' + buf)); });
    });

    // Without replaceStale, a live host must still be refused.
    await assert.rejects(() => serveWorkspaceForge({
        serviceDir: pfModuleDir,
        workspaces: [{ alias: 'demo', path: ws, enabled: true }],
        dir: stateDir,
        root,
    }));

    // With replaceStale=true and a new codeHash, it gracefully shuts down the stale child and claims the lock.
    const exitPromise = new Promise((res) => staleChild.once('exit', (code, signal) => res({ code, signal })));
    activeHost = await serveWorkspaceForge({
        serviceDir: pfModuleDir,
        workspaces: [{ alias: 'demo', path: ws, enabled: true }],
        dir: stateDir,
        root,
        replaceStale: true,
    });
    const exited = await exitPromise;
    assert.equal(exited.code, 0);
    const lock = JSON.parse(await readFile(join(stateDir, 'host.lock'), 'utf8'));
    assert.equal(lock.pid, process.pid);
    assert.equal(lock.codeHash, computeHostCodeHash(foldDir));
});
