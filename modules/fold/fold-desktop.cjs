'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');

const projectRoot = path.resolve(__dirname, '../..');
const electronExe = path.join(projectRoot, 'node_modules/electron/dist/electron.exe');

function resolveDataRoot(env) {
  if (env.VCPCHAT_DESKTOP_ROOT && path.isAbsolute(env.VCPCHAT_DESKTOP_ROOT)) {
    return path.resolve(env.VCPCHAT_DESKTOP_ROOT);
  }
  const base = env.LOCALAPPDATA;
  if (typeof base !== 'string' || !path.isAbsolute(base)) {
    throw new Error('LOCALAPPDATA is required on Windows');
  }
  return path.resolve(base, 'Threadfold-Desktop-v1');
}

function writeJsonAtomic(filePath, data) {
  const temp = `${filePath}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, filePath);
}

function ensureWelcomeNotes(root) {
  const notesDir = path.join(root, 'notes');
  fs.mkdirSync(notesDir, { recursive: true });
  const welcomeFile = path.join(notesDir, '欢迎使用本地笔记.md');
  if (!fs.existsSync(welcomeFile)) {
    fs.writeFileSync(welcomeFile, [
      '# Threadfold 本地笔记本',
      '',
      '- 把任何 `.md` 或 `.txt` 笔记放进这个文件夹，或者在软件左上角「设置 → 服务器连接 → 本地笔记与记忆文件夹」里添加你自己的笔记路径。',
      '- AI 在对话时可以直接使用 `read_note` 查阅笔记，并用 `memory_search` 按中文关键词检索记忆片段。',
      '- 示例航行备忘：白露九号快艇泊位在东港三号栈桥，备用通讯频段 73.5 MHz。',
      '',
    ].join('\n'), 'utf8');
  }
  return notesDir;
}

function prepareDesktopProfile(root) {
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(root, 'Agents'), { recursive: true });
  fs.mkdirSync(path.join(root, 'UserData'), { recursive: true });
  const dailyFile = path.join(root, 'daily.json');
  let meta;
  if (fs.existsSync(dailyFile)) {
    meta = JSON.parse(fs.readFileSync(dailyFile, 'utf8'));
  } else {
    meta = { version: 1, profileId: randomUUID(), serviceId: randomUUID(), createdAt: Date.now() };
    writeJsonAtomic(dailyFile, meta);
  }

  // Upgrade or initialize fold-runtime.json to standalone 'desktop' mode (no popup trial lock, no 12-request cap)
  const runtimeFile = path.join(root, 'fold-runtime.json');
  const nextRuntime = {
    version: 1,
    enabled: true,
    profileId: meta.profileId,
    provider: 'desktop',
    routing: 'new',
  };
  writeJsonAtomic(runtimeFile, nextRuntime);

  const notesDir = ensureWelcomeNotes(root);

  const settingsFile = path.join(root, 'settings.json');
  let settings = {
    uiMode: 'next',
    vcpServerUrl: 'https://gateway.example.invalid',
    vcpApiKey: '',
    vcpToolKey: '',
    networkNotesPaths: [notesDir],
    enableAiMessageButtons: true,
    enableDistributedServer: false,
    enableVcpToolInjection: false,
    assistantEnabled: false,
  };
  if (fs.existsSync(settingsFile)) {
    try {
      const current = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      const currentPaths = Array.isArray(current.networkNotesPaths) ? current.networkNotesPaths : [];
      settings = {
        ...current,
        uiMode: current.uiMode || 'next',
        vcpServerUrl: current.vcpServerUrl || 'https://gateway.example.invalid',
        vcpApiKey: '',
        vcpToolKey: '',
        networkNotesPaths: currentPaths.includes(notesDir) ? currentPaths : [notesDir, ...currentPaths],
        enableAiMessageButtons: current.enableAiMessageButtons !== false,
        enableDistributedServer: false,
        enableVcpToolInjection: false,
        assistantEnabled: false,
      };
    } catch { /* keep clean defaults */ }
  }
  writeJsonAtomic(settingsFile, settings);
  ensureDesktopForgeHost(root);
  return { root, meta, notesDir };
}

function computeForgeHostCodeHash(foldDir = __dirname) {
  const h = createHash('sha256');
  const files = ['forge-host.mjs'];
  const nativeDir = path.join(foldDir, 'native');
  for (const name of fs.readdirSync(nativeDir).sort()) {
    if (/^forge-.*\.mjs$/.test(name) || name === 'river.mjs' || name === 'model-keys.mjs') {
      files.push('native/' + name);
    }
  }
  for (const rel of files) {
    h.update(rel).update('\0').update(fs.readFileSync(path.join(foldDir, rel))).update('\0');
  }
  return h.digest('hex').slice(0, 24);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function ensureDesktopForgeHost(root) {
  const cfgFile = path.join(root, 'forge-host.json');
  if (!fs.existsSync(cfgFile)) return { started: false, reason: 'unconfigured' };
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  } catch {
    return { started: false, reason: 'invalid-json' };
  }
  if (!cfg || cfg.enabled === false) return { started: false, reason: 'disabled' };
  const serviceDir = typeof cfg.serviceDir === 'string' && path.isAbsolute(cfg.serviceDir) ? cfg.serviceDir : '';
  if (!serviceDir || !fs.existsSync(path.join(serviceDir, 'ProjectForgeService.js'))) {
    return { started: false, reason: 'missing-service' };
  }
  const stateDir = typeof cfg.stateDir === 'string' && path.isAbsolute(cfg.stateDir)
    ? cfg.stateDir
    : path.join(root, 'forge-state');
  fs.mkdirSync(stateDir, { recursive: true });
  const wsFile = path.join(stateDir, 'workspaces.json');
  if (Array.isArray(cfg.workspaces) && cfg.workspaces.length > 0) {
    const validWs = cfg.workspaces.filter((w) => w && typeof w.alias === 'string' && typeof w.path === 'string' && path.isAbsolute(w.path) && fs.existsSync(w.path));
    if (validWs.length > 0) {
      let existing = [];
      if (fs.existsSync(wsFile)) {
        try { existing = JSON.parse(fs.readFileSync(wsFile, 'utf8')); } catch { existing = []; }
      }
      const merged = new Map();
      for (const item of Array.isArray(existing) ? existing : []) {
        if (item && typeof item.alias === 'string' && typeof item.path === 'string' && fs.existsSync(item.path)) {
          merged.set(item.alias.trim().toLowerCase(), {
            ...(item.id ? { id: item.id } : {}),
            alias: item.alias.trim().toLowerCase(),
            path: path.resolve(item.path),
            enabled: item.enabled !== false,
          });
        }
      }
      let changed = !fs.existsSync(wsFile);
      for (const w of validWs) {
        const alias = w.alias.trim().toLowerCase();
        const resolvedPath = path.resolve(w.path);
        const prev = merged.get(alias);
        if (!prev || prev.path !== resolvedPath) {
          merged.set(alias, { ...(prev?.id ? { id: prev.id } : {}), alias, path: resolvedPath, enabled: w.enabled !== false });
          changed = true;
        }
      }
      if (changed && merged.size > 0) {
        writeJsonAtomic(wsFile, [...merged.values()]);
      }
    }
  }
  const lockFile = path.join(stateDir, 'host.lock');
  const linkFile = path.join(root, 'fold-keys', 'forge-profile.json');
  const codeHash = computeForgeHostCodeHash(path.join(projectRoot, 'modules', 'fold'));
  let stalePid = null;
  if (fs.existsSync(lockFile) && fs.existsSync(linkFile)) {
    try {
      const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      if (isPidAlive(lock?.pid)) {
        if (lock.codeHash === codeHash) {
          return { started: false, reused: true, pid: lock.pid, codeHash };
        }
        stalePid = lock.pid;
      }
    } catch { /* respawn below */ }
  }
  const nodeExe = typeof cfg.nodeExecutable === 'string' && cfg.nodeExecutable.trim() ? cfg.nodeExecutable.trim() : 'node';
  const hostScript = path.join(projectRoot, 'modules', 'fold', 'forge-host.mjs');
  if (!fs.existsSync(hostScript)) return { started: false, reason: 'missing-host-script' };
  const hostEnv = {
    ...process.env,
  };
  delete hostEnv.ELECTRON_RUN_AS_NODE;
  if (typeof cfg.bashExecutable === 'string' && cfg.bashExecutable.trim()) {
    hostEnv.BASH_EXECUTABLE = cfg.bashExecutable.trim();
  }
  const hostArgs = [hostScript, serviceDir, stateDir, root, '--profile'];
  if (stalePid) hostArgs.push('--replace-stale');
  try {
    const child = spawn(nodeExe, hostArgs, {
      cwd: projectRoot,
      env: hostEnv,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
    return { started: true, pid: child.pid, codeHash, ...(stalePid ? { replacedStale: true, previousPid: stalePid } : {}) };
  } catch (err) {
    return { started: false, reason: err?.message || 'spawn-failed' };
  }
}

function launchDesktop(options = {}) {
  const env = options.env || process.env;
  const { root } = prepareDesktopProfile(resolveDataRoot(env));
  const cleanEnv = {
    ...env,
    VCPCHAT_APP_DATA_DIR: root,
  };
  for (const key of Object.keys(cleanEnv)) {
    if (/^VCPCHAT_FOLD_/i.test(key) || key === 'ELECTRON_RUN_AS_NODE' || key === 'NODE_OPTIONS') {
      delete cleanEnv[key];
    }
  }
  const args = [
    projectRoot,
    '--mute-audio',
    `--user-data-dir=${root}`,
  ];
  if (options.allowMultipleInstances === true) {
    args.splice(2, 0, '--allow-multiple-instances');
  }
  const detached = options.detached === true;
  const child = spawn(electronExe, args, {
    cwd: projectRoot,
    env: cleanEnv,
    detached,
    windowsHide: false,
    stdio: detached ? 'ignore' : 'inherit',
  });
  if (detached) child.unref();
  return { child, root };
}

if (require.main === module) {
  const detached = process.argv.includes('--detached');
  const { child, root } = launchDesktop({ detached });
  console.log(`[Threadfold Desktop] Profile ready at: ${root} (PID: ${child.pid})`);
}

module.exports = { resolveDataRoot, prepareDesktopProfile, computeForgeHostCodeHash, ensureDesktopForgeHost, launchDesktop };
