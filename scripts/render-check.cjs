'use strict';

// node scripts/render-check.cjs：独立于生产窗口、聊天桥和公共烟测。
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const profile = mkdtempSync(join(tmpdir(), 'threadfold-render-'));
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('electron'), [__filename, `--user-data-dir=${profile}`],
      { env, stdio: 'inherit', timeout: 60000 });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
  return;
}

const { app, BrowserWindow, session } = require('electron');
app.enableSandbox();
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});


const page = join(__dirname, 'render-check.html');
const pageURL = pathToFileURL(page).href;
const testURL = pathToFileURL(join(__dirname, 'render-check.mjs')).href;
const base = pathToFileURL(join(__dirname, '../desktop/vchat/render')).href + '/';
function expected({ url, resourceType }) {
  if (url === pageURL) return resourceType === 'mainFrame';
  if (url === testURL) return resourceType === 'script';
  if (!url.startsWith(base)) return false;
  const asset = url.slice(base.length);
  switch (resourceType) {
    case 'script':
      return /^(?:[\w-]+\/)*[\w.-]+\.mjs$/.test(asset) ||
        /^vendor\/(marked|highlight|katex)\.min\.js$/.test(asset);
    case 'stylesheet':
      return asset === 'bubble.css' || asset === 'vendor/katex.min.css';
    case 'font':
      return /^vendor\/(?:fonts\/)?KaTeX_[\w-]+\.(woff2?|ttf)$/.test(asset);
    default:
      return false;
  }
}

async function exercise() {
  const errors = [];
  const isolated = session.fromPartition('render-check', { cache: false });
  isolated.enableNetworkEmulation({ offline: true });
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.webRequest.onBeforeRequest((details, callback) => {
    const cancel = !expected(details);
    if (cancel) errors.push(`意外请求 ${details.resourceType}: ${details.url}`);
    callback({ cancel });
  });
  isolated.webRequest.onErrorOccurred(({ url, error }) => errors.push(`${url}: ${error}`));

  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, webviewTag: false
    }
  });
  const contents = win.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    errors.push(`意外开窗: ${url}`);
    return { action: 'deny' };
  });
  contents.on('will-navigate', event => {
    event.preventDefault();
    errors.push(`意外跳转: ${event.url}`);
  });
  contents.on('console-message', event => {
    if (event.level === 'error') errors.push(`${event.sourceId}:${event.lineNumber} ${event.message}`);
  });
  contents.on('render-process-gone', (_event, details) => errors.push(`渲染进程退出: ${details.reason}`));
  try {
    await win.loadFile(page);
    // 固定调用测试入口，不给页面注入任何主进程能力。
    const result = await contents.executeJavaScript('window.runRenderChecks()');
    if (result?.status !== 'PASS') errors.push('页面检查未完成');
    else console.log('VCP-style UTF-16 splits:', result.boundaries, 'offline RENDER + layout (ms):', result.streamLayout);
  } catch (error) {
    errors.push(error.stack || String(error));
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
  if (errors.length) throw new Error(errors.join('\n'));
}

const deadline = setTimeout(() => { console.error('RENDER timeout'); app.exit(1); }, 45000);
app.whenReady().then(exercise).then(() => {
  clearTimeout(deadline);
  console.log('PASS RENDER / incremental / states / scopes / U04 offline / dispose');
  app.exit(0);
}, error => {
  console.error(error);
  app.exit(1);
});
