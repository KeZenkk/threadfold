'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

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
  return { root, meta, notesDir };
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
    '--allow-multiple-instances',
    `--user-data-dir=${root}`,
  ];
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

module.exports = { resolveDataRoot, prepareDesktopProfile, launchDesktop };
