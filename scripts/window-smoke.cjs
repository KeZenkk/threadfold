'use strict';
// node scripts/window-smoke.cjs [--all-displays]
const runSmoke = require('./run-smoke.cjs');
const prefix = 'threadfold-window-smoke-';
if (!process.versions.electron) return runSmoke(__filename, {
  prefix, args: ['--disable-background-networking', ...process.argv.slice(2).filter(arg => arg === '--all-displays')],
});

const { app, screen } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtemp, readFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, relative } = require('node:path');
const { openWindow } = require('../desktop/main.cjs');

app.on('window-all-closed', () => {});

function targetBounds(win, area, fraction) {
  const [minWidth, minHeight] = win.getMinimumSize();
  const width = Math.max(minWidth, Math.round(area.width * (0.58 + 0.12 * fraction)));
  const height = Math.max(minHeight, Math.round(area.height * (0.73 - 0.12 * fraction)));
  return {
    x: area.x + Math.round((area.width - width) * (0.2 + 0.55 * fraction)),
    y: area.y + Math.round((area.height - height) * (0.7 - 0.45 * fraction)),
    width, height,
  };
}

function checkBounds(actual, expected, label) {
  // 分数 DPI 下两条边可能分别取整，宽高最多相差 2 DIP。
  for (const key of ['x', 'y', 'width', 'height']) {
    assert(Math.abs(actual[key] - expected[key]) <= 2,
      `${label} ${key}: ${JSON.stringify({ actual, expected })}`);
  }
}

function nextFrame(win) {
  return win.webContents.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
}

async function checkWindow(win, id, expected, stage) {
  await nextFrame(win);
  const actual = win.getBounds();
  assert.equal(screen.getDisplayMatching(actual).id, id, `${stage}: wrong display`);
  assert.equal(win.isMaximized(), false);
  assert.equal(win.webContents.getZoomFactor(), 1, `${stage}: content zoom`);
  checkBounds(actual, expected, `${stage} display ${id}`);
  return actual;
}

async function exercise() {
  const profile = app.commandLine.getSwitchValue('user-data-dir');
  assert(basename(profile).startsWith(prefix) && !relative(tmpdir(), dirname(profile)) &&
    !relative(profile, app.getPath('userData')) && !relative(profile, app.getPath('sessionData')),
    '需要 run-smoke 的独立临时配置，未创建窗口');
  // 聊天、模型和窗口记录全部随临时 profile 在 Electron 退出后清除。
  const root = await mkdtemp(join(profile, 'fixture-'));
  const stateFile = join(root, 'window-state.json');
  const allDisplays = app.commandLine.hasSwitch('all-displays');
  if (allDisplays && process.env.TF_SECONDARY_ONLY === '1') {
    throw new Error('仅副屏模式不允许 --all-displays');
  }
  const first = runSmoke.testDisplay();
  const displays = [first];
  if (allDisplays) displays.push(...screen.getAllDisplays().filter(display => display.id !== first.id));
  const records = {};
  let win = await openWindow(root, root, root, first);
  assert.equal(screen.getDisplayMatching(win.getBounds()).id, first.id, 'initial: wrong display');
  async function closeAndRead(id) {
    const closed = once(win, 'closed');
    win.close();
    await closed;
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(state.lastDisplayId, id);
    assert.equal(state.manualZoom, 1);
    for (const [key, frame] of Object.entries(records)) {
      assert.deepEqual(state.displays[key], frame, `display ${key} record changed`);
    }
    return state.displays[id];
  }

  for (const [i, display] of displays.entries()) {
    const { id, workArea, scaleFactor } = display;
    const target = targetBounds(win, workArea, i / Math.max(1, displays.length - 1));
    // Windows 跨屏切换 DPI 时会重定尺寸，先移屏，待切换后再设目标外框。
    if (screen.getDisplayMatching(win.getBounds()).id !== id) {
      win.setPosition(target.x, target.y);
      await nextFrame(win);
    }
    win.setBounds(target);
    const before = await checkWindow(win, id, target, 'move');
    const frame = await closeAndRead(id);
    assert.equal(frame.maximized, false);
    checkBounds(frame, { ...before, x: before.x - workArea.x, y: before.y - workArea.y }, `saved display ${id}`);
    records[id] = frame;

    win = await openWindow(root, root, root, display);
    const after = await checkWindow(win, id, before, 'reopen');
    console.log('PASS window restore / zoom 100%', { id, scaleFactor, before, after });
  }
  await closeAndRead(displays.at(-1).id);
  if (!allDisplays) console.log('SKIP multi-display retention: opt in with --all-displays');
  else if (displays.length === 1) console.log('SKIP multi-display retention: only one display');
  else console.log('PASS retained display records', Object.keys(records));
}

app.whenReady().then(exercise).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
