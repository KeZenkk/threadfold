import { spawn, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const DEFAULT_ASK_USER_TITLE = '等待用户回复';
export const DEFAULT_ASK_USER_TIMEOUT = 1200;
export const MIN_ASK_USER_TIMEOUT = 1;
export const MAX_ASK_USER_TIMEOUT = 1800;
export const NO_REPLY_MESSAGE = '（对方未回复明确内容）';

const DISABLE_COMMANDS = new Set(['～', '~', '·', '`', 'disable']);
const DIALOG_SCRIPT = join(import.meta.dirname, 'ask-user-dialog.ps1');
const DEFAULT_APP_ROOT = resolve(import.meta.dirname, '../../..');

export function isDisableCommand(text) {
  return typeof text === 'string' && DISABLE_COMMANDS.has(text.trim().toLowerCase());
}

export function getAskUserDisableMessage() {
  return [
    '[System Warning] The user has explicitly disabled the ask_user tool.',
    '',
    'Critical System Constraints:',
    ' 1. From now on, you must not use the ask_user tool for the remainder of this conversation.',
    ' 2. Do not ask the user whether to wait for a reply.',
    ' 3. Do not mention or imply the use of this tool.',
    ' 4. Continue the conversation directly without pausing for user input.',
    ' 5. If user confirmation is needed, ask directly in your reply instead of using the tool.',
    '',
    'The user has clearly requested not to be interrupted. Please respect this choice and proceed with the conversation as normal.',
  ].join('\n');
}

export function resolveAskUserTimeoutSeconds(args, fallback = DEFAULT_ASK_USER_TIMEOUT) {
  const base = Number.isFinite(Number(fallback)) ? Math.trunc(Number(fallback)) : DEFAULT_ASK_USER_TIMEOUT;
  const raw = args?.timeout;
  const value = raw === undefined || raw === null ? base : Number(raw);
  if (!Number.isFinite(value)) return Math.min(MAX_ASK_USER_TIMEOUT, Math.max(MIN_ASK_USER_TIMEOUT, base));
  return Math.min(MAX_ASK_USER_TIMEOUT, Math.max(MIN_ASK_USER_TIMEOUT, Math.trunc(value)));
}

export function resolveAskUserTimeoutMs(args, fallback = DEFAULT_ASK_USER_TIMEOUT) {
  return (resolveAskUserTimeoutSeconds(args, fallback) + 10) * 1000;
}

export function parseAskUserOptions(args) {
  const options = [];
  const seen = new Set();
  const push = (text) => {
    if (options.length >= 9 || typeof text !== 'string') return;
    const clean = text.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    options.push([String(options.length + 1), clean]);
  };
  if (Array.isArray(args?.options)) {
    for (const item of args.options) push(item);
  }
  for (let i = 1; i <= 9; i++) {
    const key = `option0${i}`;
    if (args && Object.hasOwn(args, key)) push(args[key]);
  }
  return options;
}

function parseCssColor(raw) {
  const value = String(raw ?? '').trim();
  if (/^#[0-9a-fA-F]{3}$/.test(value)) {
    const rgb = [value[1], value[2], value[3]].map(ch => parseInt(ch + ch, 16));
    return { rgb, alpha: 1 };
  }
  if (/^#[0-9a-fA-F]{6}$/.test(value)) {
    const rgb = [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16));
    return { rgb, alpha: 1 };
  }
  const match = /^(rgb|rgba)\(([^()]+)\)$/i.exec(value);
  if (!match) throw new Error('Unsupported CSS color');
  const parts = match[2].split(',').map(p => Number(p.trim()));
  const expected = match[1].toLowerCase() === 'rgba' ? 4 : 3;
  if (parts.length !== expected || parts.some(n => !Number.isFinite(n))) {
    throw new Error('Invalid color components');
  }
  if (!parts.slice(0, 3).every(c => c >= 0 && c <= 255)) throw new Error('Invalid RGB');
  const alpha = parts.length === 4 ? parts[3] : 1;
  if (alpha < 0 || alpha > 1) throw new Error('Invalid alpha');
  return { rgb: parts.slice(0, 3).map(c => Math.round(c)), alpha };
}

function readWindowsAppsUseLightTheme() {
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', '/v', 'AppsUseLightTheme'],
      { encoding: 'utf8', windowsHide: true, timeout: 1500 },
    );
    const match = /AppsUseLightTheme\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i.exec(out);
    if (!match) return null;
    return Number(match[1]) !== 0 ? 'light' : 'dark';
  } catch {
    return null;
  }
}

// One-shot Threadfold CSS palette snapshot (ported from VCP WaitingForUrReply/dialog_theme.py).
export function readDialogTheme({ dataRoot, appRoot = DEFAULT_APP_ROOT, systemThemeReader = readWindowsAppsUseLightTheme } = {}) {
  try {
    const settingsCandidates = [
      ...(dataRoot ? [join(dataRoot, 'settings.json')] : []),
      join(appRoot, 'AppData', 'settings.json'),
    ];
    let mode = 'dark';
    for (const file of settingsCandidates) {
      try {
        const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(text);
        if (typeof parsed?.currentThemeMode === 'string') {
          mode = parsed.currentThemeMode;
          break;
        }
      } catch { /* try next candidate */ }
    }
    if (mode === 'system') mode = systemThemeReader() ?? 'dark';
    if (mode !== 'light' && mode !== 'dark') mode = 'dark';

    const cssRaw = readFileSync(join(appRoot, 'styles', 'themes.css'), 'utf8').replace(/^\uFEFF/, '');
    const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
    const values = new Map();
    for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = match[1].split(',').map(s => s.trim());
      const base = selectors.some(s => s === ':root' || s === 'body');
      const dark = selectors.some(s => /^body\[data-vcp-theme\s*=\s*['"]dark['"]\]$/.test(s));
      const light = selectors.some(s => s === 'body.light-theme' || /^body\[data-vcp-theme\s*=\s*['"]light['"]\]$/.test(s));
      if (!(base || (mode === 'light' ? light : dark))) continue;
      for (const decl of match[2].matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)\s*;/g)) {
        values.set(decl[1], decl[2].trim());
      }
    }

    const resolveVar = (name, seen = new Set()) => {
      if (seen.has(name) || seen.size > 16 || !values.has(name)) throw new Error('Cyclic or missing CSS variable');
      seen.add(name);
      const raw = values.get(name).replace(/\s*!important\s*$/, '').trim();
      const alias = /^var\(\s*(--[\w-]+)\s*\)$/.exec(raw);
      return alias ? resolveVar(alias[1], seen) : raw;
    };

    const baseRgb = parseCssColor(resolveVar('--primary-bg')).rgb;
    const toHex = (varName) => {
      const { rgb, alpha } = parseCssColor(resolveVar(varName));
      const blended = rgb.map((c, i) => Math.round(c * alpha + baseRgb[i] * (1 - alpha)));
      return '#' + blended.map(c => c.toString(16).toUpperCase().padStart(2, '0')).join('');
    };

    const mapping = [
      ['#141E1B', '--primary-bg'],
      ['#202D29', '--accent-bg'],
      ['#0D1613', '--input-bg'],
      ['#EDF3F1', '--primary-text'],
      ['#D5E1DC', '--primary-text'],
      ['#B7C7C2', '--secondary-text'],
      ['#8AA297', '--secondary-text'],
      ['#627B6F', '--placeholder-text'],
      ['#35483F', '--border-color'],
      ['#34483F', '--border-color'],
      ['#86E5BA', '--highlight-text'],
      ['#10251A', '--text-on-accent'],
    ];
    const fallbacks = {
      '--placeholder-text': '--secondary-text',
      '--input-bg': '--tertiary-bg',
      '--text-on-accent': '--vcp-ui-on-accent',
    };
    const palette = {};
    for (const [slot, variable] of mapping) {
      try {
        palette[slot] = toHex(variable);
      } catch {
        const fb = fallbacks[variable];
        if (fb) {
          try { palette[slot] = toHex(fb); } catch { /* keep WPF default */ }
        }
      }
    }
    return palette;
  } catch {
    return {};
  }
}

export function interpretDialogOutcome(response, options) {
  if (!response || typeof response !== 'object') return NO_REPLY_MESSAGE;
  const kind = response.kind;
  if (kind === 'disable') return getAskUserDisableMessage();
  if (kind === 'option') {
    const text = typeof response.text === 'string' ? response.text : '';
    return options.some(([, content]) => content === text) ? text : NO_REPLY_MESSAGE;
  }
  if (kind !== 'text') return NO_REPLY_MESSAGE;
  const output = typeof response.text === 'string' ? response.text.trim() : '';
  if (!output) return NO_REPLY_MESSAGE;
  if (isDisableCommand(output)) return getAskUserDisableMessage();
  if (/^\d+$/.test(output)) {
    const idx = Number(output);
    if (idx >= 1 && idx <= options.length) return options[idx - 1][1];
  }
  return output;
}

export function showWindowsAskUserDialog(payload, signal, { scriptPath = DIALOG_SCRIPT, platform = process.platform } = {}) {
  if (platform !== 'win32') return Promise.resolve('（当前系统暂不支持桌面弹窗回复）');
  if (payload.timeout <= 0) return Promise.resolve(NO_REPLY_MESSAGE);
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('ABORTED'));

  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const executable = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const escapedScript = scriptPath.replace(/'/g, "''");
  const bootstrap = `$ProgressPreference='SilentlyContinue'; & ([scriptblock]::Create([IO.File]::ReadAllText('${escapedScript}', [Text.Encoding]::UTF8)))`;
  const encoded = Buffer.from(bootstrap, 'utf16le').toString('base64');

  return new Promise((accept, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child;
    let hardTimer;

    const cleanup = () => {
      if (hardTimer) clearTimeout(hardTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    const killChild = () => {
      if (!child || child.exitCode !== null || child.killed) return;
      try { child.kill(); } catch { /* ignore already exited */ }
    };

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    const onAbort = () => {
      killChild();
      settle(reject, signal?.reason ?? new Error('ABORTED'));
    };

    try {
      child = spawn(executable, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-STA',
        '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded,
      ], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      settle(accept, NO_REPLY_MESSAGE);
      return;
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    hardTimer = setTimeout(() => {
      killChild();
      settle(accept, NO_REPLY_MESSAGE);
    }, (payload.timeout + 5) * 1000);
    hardTimer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (stdout.length < 131072) stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length < 16384) stderr += chunk; });

    child.once('error', () => {
      settle(accept, NO_REPLY_MESSAGE);
    });

    child.once('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        if (stderr.trim()) process.stderr.write(`ask_user dialog failed: ${stderr.trim().slice(0, 500)}\n`);
        settle(accept, NO_REPLY_MESSAGE);
        return;
      }
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '';
      try {
        const response = JSON.parse(line);
        settle(accept, interpretDialogOutcome(response, payload.options));
      } catch {
        settle(accept, NO_REPLY_MESSAGE);
      }
    });

    try {
      child.stdin.end(JSON.stringify(payload), 'utf8');
    } catch {
      killChild();
      settle(accept, NO_REPLY_MESSAGE);
    }
  });
}

export function summarizeAskUserKey(args) {
  const options = parseAskUserOptions(args);
  const title = typeof args?.title === 'string' && args.title.trim()
    ? args.title.trim().slice(0, 60)
    : DEFAULT_ASK_USER_TITLE;
  const promptFull = typeof args?.prompt === 'string' ? args.prompt.replace(/\s+/g, ' ').trim() : '';
  let prompt = promptFull.slice(0, 200);
  const timeout = resolveAskUserTimeoutSeconds(args);
  const build = () => JSON.stringify({
    title,
    ...(prompt ? { prompt } : {}),
    ...(options.length ? { optionCount: options.length } : {}),
    timeout,
  });
  let raw = build();
  while (raw.length > 512 && prompt.length > 16) {
    prompt = prompt.slice(0, Math.floor(prompt.length * 0.7));
    raw = build();
  }
  if (raw.length > 512) {
    raw = JSON.stringify({ title: title.slice(0, 24), optionCount: options.length, timeout });
  }
  return raw;
}

export function summarizeAskUserReceipt(rawReceipt) {
  const text = String(rawReceipt ?? '').trim();
  if (!text) return '未回复';
  if (text.startsWith('[System Warning]')) return '用户已禁用 ask_user';
  const oneLine = text.replace(/\s+/g, ' ');
  return oneLine.length > 120 ? oneLine.slice(0, 117) + '...' : oneLine;
}

export function createAskUserReader({ dataRoot, appRoot = DEFAULT_APP_ROOT, dialogRunner, defaultTimeout = DEFAULT_ASK_USER_TIMEOUT, systemThemeReader } = {}) {
  const runDialog = typeof dialogRunner === 'function'
    ? dialogRunner
    : (payload, signal) => showWindowsAskUserDialog(payload, signal);

  return {
    name: 'ask_user',
    effect: 'interactive',
    description: '弹出桌面交互单卡片暂停并等待用户选择预设选项或输入回复，收到回复后继续当前推理。支持点击选项、Alt+1~9 快选、Enter 发送、Shift+Enter 换行、Esc 取消或点击“不再询问”。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1, maxLength: 4000, description: '向用户展示的询问内容或待确认问题（必填）。' },
        title: { type: 'string', maxLength: 120, description: '弹出卡片标题，默认“等待用户回复”。' },
        options: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 400 },
          maxItems: 9,
          description: '预设快捷选项列表（最多 9 项；也可兼容使用 option01..option09）。',
        },
        option01: { type: 'string', maxLength: 400, description: '预设快捷选项 1（Alt+1）。' },
        option02: { type: 'string', maxLength: 400, description: '预设快捷选项 2（Alt+2）。' },
        option03: { type: 'string', maxLength: 400, description: '预设快捷选项 3（Alt+3）。' },
        option04: { type: 'string', maxLength: 400, description: '预设快捷选项 4（Alt+4）。' },
        option05: { type: 'string', maxLength: 400, description: '预设快捷选项 5（Alt+5）。' },
        option06: { type: 'string', maxLength: 400, description: '预设快捷选项 6（Alt+6）。' },
        option07: { type: 'string', maxLength: 400, description: '预设快捷选项 7（Alt+7）。' },
        option08: { type: 'string', maxLength: 400, description: '预设快捷选项 8（Alt+8）。' },
        option09: { type: 'string', maxLength: 400, description: '预设快捷选项 9（Alt+9）。' },
        placeholder: { type: 'string', maxLength: 1000, description: '输入框预填并默认全选的文本。' },
        timeout: { type: 'integer', minimum: MIN_ASK_USER_TIMEOUT, maximum: MAX_ASK_USER_TIMEOUT, default: DEFAULT_ASK_USER_TIMEOUT, description: '等待用户响应的超时秒数（默认 1200 秒，范围 1..1800）。' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    async read(args, signal) {
      signal?.throwIfAborted();
      const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt) return NO_REPLY_MESSAGE;
      const title = typeof args?.title === 'string' && args.title.trim()
        ? args.title.trim().slice(0, 120)
        : DEFAULT_ASK_USER_TITLE;
      const placeholder = typeof args?.placeholder === 'string' ? args.placeholder : '';
      const timeout = resolveAskUserTimeoutSeconds(args, defaultTimeout);
      const options = parseAskUserOptions(args);
      const theme = readDialogTheme({ dataRoot, appRoot, systemThemeReader });
      const result = await runDialog({ prompt, options, timeout, placeholder, title, theme }, signal);
      signal?.throwIfAborted();
      const text = typeof result === 'string' && result.trim() ? result : NO_REPLY_MESSAGE;
      return Buffer.byteLength(text, 'utf8') > 65000
        ? text.slice(0, 20000) + '\n[truncated]'
        : text;
    },
  };
}
