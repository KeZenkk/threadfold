'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MAX_REPLAY_CHARS = 256 * 1024;
let ptyModule = null;

function ensurePrebuiltPtyLinked() {
    try {
        const pkgFile = require.resolve('node-pty/package.json');
        const ptyRoot = path.dirname(pkgFile);
        const releaseDir = path.join(ptyRoot, 'build', 'Release');
        const prebuildDir = path.join(ptyRoot, 'prebuilds', `${process.platform}-${process.arch}`);
        const probe = process.platform === 'win32' ? 'conpty.node' : 'pty.node';
        if (fs.existsSync(path.join(releaseDir, probe)) || !fs.existsSync(path.join(prebuildDir, probe))) {
            return;
        }
        fs.mkdirSync(releaseDir, { recursive: true });
        for (const entry of fs.readdirSync(prebuildDir, { withFileTypes: true })) {
            if (entry.name.endsWith('.pdb')) continue;
            const src = path.join(prebuildDir, entry.name);
            const dst = path.join(releaseDir, entry.name);
            if (entry.isFile() && !fs.existsSync(dst)) {
                fs.copyFileSync(src, dst);
            } else if (entry.isDirectory()) {
                fs.mkdirSync(dst, { recursive: true });
                for (const sub of fs.readdirSync(src, { withFileTypes: true })) {
                    if (sub.isFile() && !sub.name.endsWith('.pdb')) {
                        const subDst = path.join(dst, sub.name);
                        if (!fs.existsSync(subDst)) fs.copyFileSync(path.join(src, sub.name), subDst);
                    }
                }
            }
        }
    } catch {
        // fallback to stdio shell if prebuilds cannot be linked
    }
}

function loadPty() {
    if (!ptyModule) {
        ensurePrebuiltPtyLinked();
        ptyModule = require('node-pty');
    }
    return ptyModule;
}

function resolveDefaultShell() {
    if (process.platform === 'win32') {
        const sysRoot = process.env.SystemRoot || 'C:\\Windows';
        const winPs = `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
        return {
            file: fs.existsSync(winPs) ? winPs : 'powershell.exe',
            args: ['-NoLogo'],
        };
    }
    return {
        file: process.env.SHELL || '/bin/bash',
        args: [],
    };
}

function resolveDefaultCwd() {
    const home = os.homedir();
    return fs.existsSync(home) ? home : process.cwd();
}

function buildCleanEnv() {
    const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    return env;
}

function createPipeFallbackPty(shell, options) {
    const args = process.platform === 'win32'
        ? ['-NoLogo', '-NoExit', '-Command', '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8']
        : ['-i'];
    const proc = spawn(shell.file, args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    const dataHandlers = [];
    const exitHandlers = [];
    let lineBuf = '';
    const emitData = (chunk) => {
        const text = String(chunk).replace(/\r?\n/g, '\r\n');
        for (const fn of dataHandlers) fn(text);
    };
    proc.stdout?.on('data', emitData);
    proc.stderr?.on('data', emitData);
    proc.on('close', (code) => {
        for (const fn of exitHandlers) fn({ exitCode: code ?? 0 });
    });
    return {
        pid: proc.pid,
        onData(fn) { dataHandlers.push(fn); },
        onExit(fn) { exitHandlers.push(fn); },
        write(data) {
            for (const ch of String(data)) {
                if (ch === '\r' || ch === '\n') {
                    emitData('\r\n');
                    proc.stdin?.write(lineBuf + '\n');
                    lineBuf = '';
                } else if (ch === '\x7f' || ch === '\b') {
                    if (lineBuf.length > 0) {
                        lineBuf = lineBuf.slice(0, -1);
                        emitData('\b \b');
                    }
                } else {
                    lineBuf += ch;
                    emitData(ch);
                }
            }
        },
        resize() {},
        kill() { proc.kill(); },
    };
}

const sessions = new Map();
const poolListeners = new Set();

function emitPoolChanged() {
    for (const listener of poolListeners) {
        try {
            listener();
        } catch {
            // ignore listener errors
        }
    }
}

function getOrCreateRecord(terminalId = 'user') {
    if (sessions.has(terminalId)) return sessions.get(terminalId);
    if (terminalId !== 'user') return null;
    const record = {
        id: 'user',
        kind: 'user',
        cols: 80,
        rows: 24,
        pty: null,
        replay: '',
        mirrors: new Set(),
        cwd: resolveDefaultCwd(),
    };
    sessions.set('user', record);
    return record;
}

function appendReplay(record, chunk) {
    if (!chunk) return;
    record.replay += chunk;
    if (record.replay.length > MAX_REPLAY_CHARS) {
        record.replay = record.replay.slice(-MAX_REPLAY_CHARS);
    }
}

function getSessionState(terminalId = 'user') {
    const record = getOrCreateRecord(terminalId);
    if (!record) {
        return { exists: false, running: false, pid: null, cols: 80, rows: 24, kind: 'agent', busy: false };
    }
    return {
        exists: true,
        running: Boolean(record.pty),
        pid: record.pty?.pid ?? null,
        cols: record.cols,
        rows: record.rows,
        kind: record.kind,
        busy: false,
        inputPending: false,
        inputQueue: '',
    };
}

function ensureMirrorSession(terminalId = 'user') {
    const record = getOrCreateRecord(terminalId);
    if (!record) throw new Error(`终端 ${terminalId} 不存在。`);
    if (record.pty) return record.pty;

    const shell = resolveDefaultShell();
    const spawnOpts = {
        name: 'xterm-256color',
        cols: record.cols,
        rows: record.rows,
        cwd: fs.existsSync(record.cwd) ? record.cwd : resolveDefaultCwd(),
        env: buildCleanEnv(),
        useConpty: process.platform === 'win32',
    };
    let child;
    try {
        const pty = loadPty();
        child = pty.spawn(shell.file, shell.args, spawnOpts);
    } catch {
        child = createPipeFallbackPty(shell, spawnOpts);
    }
    record.pty = child;

    child.onData((data) => {
        if (record.pty !== child) return;
        appendReplay(record, data);
        for (const mirror of [...record.mirrors]) {
            try {
                mirror.onData?.(data);
            } catch {
                // ignore detached mirror error
            }
        }
    });

    child.onExit(({ exitCode } = {}) => {
        if (record.pty !== child) return;
        record.pty = null;
        for (const mirror of [...record.mirrors]) {
            try {
                mirror.onExit?.(exitCode ?? null, { removed: false, reason: 'exited' });
            } catch {
                // ignore
            }
        }
        emitPoolChanged();
    });

    emitPoolChanged();
    return child;
}

function getTerminalReplay(terminalId = 'user') {
    return getOrCreateRecord(terminalId)?.replay || '';
}

function attachMirror(callbacks = {}, terminalId = 'user') {
    const record = getOrCreateRecord(terminalId);
    if (!record) throw new Error(`终端 ${terminalId} 不存在。`);
    if (record.replay) {
        callbacks.onData?.(record.replay);
    }
    record.mirrors.add(callbacks);
    return () => {
        record.mirrors.delete(callbacks);
    };
}

function writeSessionInput(data, terminalId = 'user') {
    const record = getOrCreateRecord(terminalId);
    if (!record?.pty) return false;
    record.pty.write(data);
    return true;
}

async function writeDirectoryCommand(command, terminalId = 'user') {
    const record = getOrCreateRecord(terminalId);
    if (!record?.pty) return false;
    record.pty.write(command);
    return true;
}

function resizeSession(cols, rows, terminalId = 'user') {
    const record = getOrCreateRecord(terminalId);
    if (!record) return false;
    record.cols = cols;
    record.rows = rows;
    if (record.pty) {
        try {
            record.pty.resize(cols, rows);
        } catch {
            // ignore transient ConPTY resize race
        }
        for (const mirror of [...record.mirrors]) {
            try {
                mirror.onResize?.(cols, rows);
            } catch {
                // ignore
            }
        }
    }
    return true;
}

function clearSessionScreen(terminalId = 'user') {
    const record = getOrCreateRecord(terminalId);
    if (!record) return false;
    record.replay = '';
    for (const mirror of [...record.mirrors]) {
        try {
            mirror.onClear?.();
        } catch {
            // ignore
        }
    }
    if (record.pty) {
        try {
            record.pty.write(process.platform === 'win32' ? 'Clear-Host\r' : '\x0c');
        } catch {
            return false;
        }
        return true;
    }
    return false;
}

function killPtySafely(ptyProc) {
    if (!ptyProc) return;
    if (process.platform === 'win32' && Number.isInteger(ptyProc.pid) && ptyProc.pid > 0) {
        try {
            const killer = spawn('taskkill.exe', ['/T', '/F', '/PID', String(ptyProc.pid)], {
                windowsHide: true,
                stdio: 'ignore',
            });
            killer.unref?.();
            return;
        } catch {
            // fallback to ptyProc.kill()
        }
    }
    try {
        ptyProc.kill();
    } catch {
        // ignore
    }
}

function restartSession(terminalId = 'user') {
    const record = getOrCreateRecord(terminalId);
    if (!record) throw new Error(`终端 ${terminalId} 不存在。`);
    if (record.pty) {
        const prev = record.pty;
        record.pty = null;
        killPtySafely(prev);
    }
    record.replay = '';
    for (const mirror of [...record.mirrors]) {
        try {
            mirror.onClear?.();
        } catch {
            // ignore
        }
    }
    ensureMirrorSession(terminalId);
    return getSessionState(terminalId);
}

function interruptTerminal(terminalId = 'user') {
    const record = getOrCreateRecord(terminalId);
    if (!record?.pty) return { interrupted: false };
    record.pty.write('\x03');
    return { interrupted: true };
}

function listTerminalStates() {
    const record = getOrCreateRecord('user');
    return [{
        id: 'user',
        kind: 'user',
        label: '终端',
        running: Boolean(record?.pty),
        pid: record?.pty?.pid ?? null,
        busy: false,
    }];
}

function subscribeTerminalPool(listener) {
    if (typeof listener !== 'function') return () => {};
    poolListeners.add(listener);
    return () => poolListeners.delete(listener);
}

function disposeAllSessions() {
    for (const record of sessions.values()) {
        if (record.pty) {
            const proc = record.pty;
            record.pty = null;
            killPtySafely(proc);
        }
        record.mirrors.clear();
    }
}

function listCommandRuns() {
    return [];
}

function getCommandRun() {
    return null;
}

function subscribeCommandRuns() {
    return () => {};
}

module.exports = {
    getSessionState,
    ensureMirrorSession,
    getTerminalReplay,
    attachMirror,
    writeSessionInput,
    writeDirectoryCommand,
    resizeSession,
    clearSessionScreen,
    restartSession,
    interruptTerminal,
    listTerminalStates,
    subscribeTerminalPool,
    disposeAllSessions,
    listCommandRuns,
    getCommandRun,
    subscribeCommandRuns,
};
