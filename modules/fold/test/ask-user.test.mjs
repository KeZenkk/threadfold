import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  DEFAULT_ASK_USER_TIMEOUT,
  DEFAULT_ASK_USER_TITLE,
  MAX_ASK_USER_TIMEOUT,
  MIN_ASK_USER_TIMEOUT,
  NO_REPLY_MESSAGE,
  createAskUserReader,
  getAskUserDisableMessage,
  interpretDialogOutcome,
  parseAskUserOptions,
  readDialogTheme,
  resolveAskUserTimeoutMs,
  resolveAskUserTimeoutSeconds,
  showWindowsAskUserDialog,
  summarizeAskUserKey,
  summarizeAskUserReceipt,
} from '../native/ask-user.mjs';
import { buildDesktopToolReaders, isDesktopTool, summarizeDesktopToolReceipt, validDesktopToolCard } from '../native/desktop-tools.mjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { bindAbilities, createToolRun } from '../runtime/run-tools.mjs';
import { beginCard, endCard, validCards } from '../runtime/tool-cards.mjs';

test('parseAskUserOptions merges options array and option01..option09, trims, deduplicates, and caps at 9', () => {
  const opts = parseAskUserOptions({
    options: ['  方案 A  ', '', '方案 B', '方案 A'],
    option01: '方案 B',
    option02: '方案 C',
    option03: 'D',
    option04: 'E',
    option05: 'F',
    option06: 'G',
    option07: 'H',
    option08: 'I',
    option09: 'J',
  });
  assert.equal(opts.length, 9);
  assert.deepEqual(opts[0], ['1', '方案 A']);
  assert.deepEqual(opts[1], ['2', '方案 B']);
  assert.deepEqual(opts[2], ['3', '方案 C']);
  assert.deepEqual(opts[8], ['9', 'I']);
});

test('resolveAskUserTimeoutSeconds and Ms clamp cleanly to 1..1800s with 1200s default', () => {
  assert.equal(resolveAskUserTimeoutSeconds({}), DEFAULT_ASK_USER_TIMEOUT);
  assert.equal(resolveAskUserTimeoutMs({}), (DEFAULT_ASK_USER_TIMEOUT + 10) * 1000);
  assert.equal(resolveAskUserTimeoutSeconds({ timeout: 0 }), MIN_ASK_USER_TIMEOUT);
  assert.equal(resolveAskUserTimeoutSeconds({ timeout: -5 }), MIN_ASK_USER_TIMEOUT);
  assert.equal(resolveAskUserTimeoutSeconds({ timeout: 9999 }), MAX_ASK_USER_TIMEOUT);
  assert.equal(resolveAskUserTimeoutMs({ timeout: 1200 }), 1210000);
  assert.equal(resolveAskUserTimeoutSeconds({ timeout: 45.9 }), 45);
});

test('interpretDialogOutcome mirrors VCP WaitingForUrReply semantics', () => {
  const options = [['1', '立即处理'], ['2', '稍后处理']];
  assert.equal(interpretDialogOutcome({ kind: 'option', text: '立即处理' }, options), '立即处理');
  assert.equal(interpretDialogOutcome({ kind: 'option', text: '伪造选项' }, options), NO_REPLY_MESSAGE);
  assert.equal(interpretDialogOutcome({ kind: 'text', text: '2' }, options), '稍后处理');
  assert.equal(interpretDialogOutcome({ kind: 'text', text: '9' }, options), '9');
  assert.equal(interpretDialogOutcome({ kind: 'text', text: '自定义说明' }, options), '自定义说明');
  assert.equal(interpretDialogOutcome({ kind: 'text', text: '   ' }, options), NO_REPLY_MESSAGE);
  assert.equal(interpretDialogOutcome({ kind: 'cancel', text: '' }, options), NO_REPLY_MESSAGE);
  assert.equal(interpretDialogOutcome({ kind: 'disable', text: '' }, options), getAskUserDisableMessage());
  for (const cmd of ['～', '~', '·', '`', 'disable', 'DISABLE']) {
    assert.equal(interpretDialogOutcome({ kind: 'text', text: cmd }, options), getAskUserDisableMessage());
  }
});

test('readDialogTheme parses Threadfold dark/light CSS variables with alpha blending and falls back cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fold-ask-theme-'));
  try {
    await mkdir(join(root, 'styles'), { recursive: true });
    await writeFile(join(root, 'settings.json'), JSON.stringify({ currentThemeMode: 'dark' }), 'utf8');
    await writeFile(join(root, 'styles', 'themes.css'), `
:root, body[data-vcp-theme="dark"] {
  --primary-bg: #131C31;
  --accent-bg: #2E4A7D;
  --tertiary-bg: #152038;
  --input-bg: rgba(19, 28, 49, 0.5);
  --primary-text: #F4F5FA;
  --secondary-text: #B8C6E0;
  --border-color: rgba(155, 107, 158, 0.5);
  --highlight-text: #FF8DA1;
  --text-on-accent: var(--primary-bg);
}
body.light-theme, body[data-vcp-theme="light"] {
  --primary-bg: #F6F9FC;
  --accent-bg: #D9E8F5;
  --input-bg: #FFFFFF;
  --primary-text: #131C31;
  --secondary-text: #4B5B73;
  --placeholder-text: #7A8BA3;
  --border-color: #C8D6E5;
  --highlight-text: #38ADA9;
  --text-on-accent: #FFFFFF;
}
`, 'utf8');

    const dark = readDialogTheme({ dataRoot: root, appRoot: root });
    assert.equal(dark['#141E1B'], '#131C31');
    assert.equal(dark['#86E5BA'], '#FF8DA1');
    assert.equal(dark['#10251A'], '#131C31');
    assert.equal(dark['#627B6F'], '#B8C6E0'); // fallback to --secondary-text
    assert.match(dark['#35483F'], /^#[0-9A-F]{6}$/);

    await writeFile(join(root, 'settings.json'), JSON.stringify({ currentThemeMode: 'system' }), 'utf8');
    const light = readDialogTheme({ dataRoot: root, appRoot: root, systemThemeReader: () => 'light' });
    assert.equal(light['#141E1B'], '#F6F9FC');
    assert.equal(light['#86E5BA'], '#38ADA9');
    assert.equal(light['#627B6F'], '#7A8BA3');

    const empty = readDialogTheme({ dataRoot: join(root, 'missing'), appRoot: join(root, 'missing') });
    assert.deepEqual(empty, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('summarizeAskUserKey keeps long prompts within 512 chars and validDesktopToolCard accepts it', () => {
  const longPrompt = '问题'.repeat(1500);
  const args = {
    title: '重要确认'.repeat(30),
    prompt: longPrompt,
    options: Array.from({ length: 9 }, (_, i) => `选项${i + 1}_` + '描述'.repeat(50)),
    timeout: 600,
  };
  const key = summarizeAskUserKey(args);
  assert.ok(key.length <= 512, `expected <= 512, got ${key.length}`);
  const parsed = JSON.parse(key);
  assert.equal(parsed.optionCount, 9);
  assert.equal(parsed.timeout, 600);
  assert.equal(isDesktopTool('ask_user'), true);

  const run = {};
  beginCard(run, { id: 'call_ask_1', name: 'ask_user', arguments: args });
  assert.ok(run.openCard);
  assert.equal(endCard(run, 'call_ask_1', 'ok', '选了方案 A'), true);
  assert.equal(validCards(run.cards), true);
  assert.equal(validDesktopToolCard(run.cards[0]), true);
  assert.equal(run.cards[0].value, '选了方案 A');
  assert.equal(summarizeDesktopToolReceipt('ask_user', getAskUserDisableMessage()), '用户已禁用 ask_user');
  assert.equal(summarizeAskUserReceipt(''), '未回复');
});

test('ask_user integrates with buildDesktopToolReaders, bindAbilities, and createToolRun with abort propagation', async () => {
  const captured = [];
  const { readers } = buildDesktopToolReaders({
    askUserOptions: {
      dialogRunner: async (payload, signal) => {
        captured.push({ payload, aborted: signal.aborted });
        signal.throwIfAborted();
        return '立即推进方案 A';
      },
    },
  });
  const askReader = readers.find(r => r.name === 'ask_user');
  assert.ok(askReader);
  assert.equal(askReader.effect, 'interactive');

  const controller = new AbortController();
  const profile = {
    ...createModelProfile({ baseUrl: 'https://example.org/v1', modelId: 'test', contextWindow: 32768 }, 'model-key-test'),
    desktop: true,
    evidence: {},
  };
  const catalog = bindAbilities([{
    id: 'desktop-native',
    version: '2',
    manual: '测试手册',
    readers,
  }], profile);
  const toolRun = createToolRun(catalog, profile, 'run_ask_1');
  assert.deepEqual(toolRun.tools.map(t => t.name), ['vability', 'fc']);

  const fc = toolRun.tools.find(t => t.name === 'fc');
  const seenTimeouts = [];
  const origTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    seenTimeouts.push(ms);
    return origTimeout.call(AbortSignal, ms);
  };
  let res;
  try {
    res = await fc.execute('call_1', {
      tool: 'ask_user',
      prompt: '请选择下一步',
      options: ['立即推进方案 A', '暂缓'],
      timeout: 1200,
    }, controller.signal);
  } finally {
    AbortSignal.timeout = origTimeout;
  }
  assert.deepEqual(seenTimeouts, [1210000]);
  assert.equal(res.content[0].text, '立即推进方案 A');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].payload.title, DEFAULT_ASK_USER_TITLE);
  assert.equal(captured[0].payload.timeout, 1200);
  assert.deepEqual(captured[0].payload.options, [['1', '立即推进方案 A'], ['2', '暂缓']]);

  // Verify parent abort terminates interactive wait promptly.
  const abortCtl = new AbortController();
  const hangingReader = createAskUserReader({
    dialogRunner: (_payload, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason ?? new Error('ABORTED')), { once: true });
    }),
  });
  const hangCatalog = bindAbilities([{ id: 'desktop-native', version: '2', manual: 'm', readers: [hangingReader] }], profile);
  const hangRun = createToolRun(hangCatalog, profile, 'run_ask_2');
  const hangFc = hangRun.tools.find(t => t.name === 'fc');
  const pending = hangFc.execute('call_hang', { tool: 'ask_user', prompt: '等待取消', timeout: 1200 }, abortCtl.signal);
  setTimeout(() => abortCtl.abort(new Error('USER_STOPPED')), 30);
  await assert.rejects(pending, /ABORTED/);
});

test('showWindowsAskUserDialog rejects immediately on already aborted signal and handles non-win32 cleanly', async () => {
  const res = await showWindowsAskUserDialog({ prompt: 'hi', options: [], timeout: 10 }, undefined, { platform: 'linux' });
  assert.match(res, /暂不支持/);

  const ctl = new AbortController();
  ctl.abort(new Error('STOP'));
  await assert.rejects(
    showWindowsAskUserDialog({ prompt: 'hi', options: [], timeout: 10 }, ctl.signal, { platform: 'win32' }),
    /STOP/,
  );
});

if (process.platform === 'win32') {
  test('ask-user-dialog.ps1 parses cleanly with Windows PowerShell 5.1 parser', () => {
    const script = join(import.meta.dirname, '../native/ask-user-dialog.ps1');
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const ps = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const cmd = `$errors = $null; $tokens = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${script.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.ToString() } | Write-Error; exit 1 }; Write-Output 'PS1_PARSE_OK'`;
    const out = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', cmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    assert.match(out, /PS1_PARSE_OK/);
  });
}
