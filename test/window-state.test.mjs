import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { restoreWindow, trackWindow } from '../desktop/window-state.cjs';

const right = { id: 0, workArea: { x: 0, y: 0, width: 3840, height: 2100 } };
const left = { id: 7, workArea: { x: -2560, y: -240, width: 2560, height: 1400 } };
const a = { x: 230, y: 100, width: 1840, height: 1200, maximized: true };
const b = { x: 80, y: 30, width: 960, height: 720, maximized: false };
const saved = { lastDisplayId: 7, displays: { 0: a, 7: b }, manualZoom: 1.25 };
const leftBounds = { x: -2480, y: -210, width: 960, height: 720 };

function screens(cursor = right) {
  return Object.assign(new EventEmitter(), {
    connected: [right, left],
    getAllDisplays() { return this.connected; },
    getCursorScreenPoint: () => cursor.workArea,
    getDisplayNearestPoint: point => point.x < 0 ? left : right,
    getDisplayMatching(rect) { return this.connected.find(d => d === left && rect.x + rect.width / 2 < 0) ?? right; },
  });
}

function windowStub() {
  return Object.assign(new EventEmitter(), {
    writes: 0,
    isMaximized() { return !!this.maxBounds; },
    isFullScreen: () => false,
    isMinimized() { return !!this.minimized; },
    getNormalBounds() { return this.normal; },
    getBounds() { return this.maxBounds ?? this.normal; },
    setBounds(bounds) { this.writes++; this.normal = bounds; },
    maximize() { this.maxBounds = this.normal.x < 0 ? left.workArea : right.workArea; this.emit('maximize'); },
    unmaximize() { this.maxBounds = null; this.emit('unmaximize'); },
  });
}

test('首次按指针所在屏的工作区居中，旧自动 zoom 与旧全局外框不迁移', () => {
  const first = restoreWindow(screens(left), { width: 2200, height: 1520, maximized: true, zoom: 2 });
  assert.deepEqual(first.bounds, { x: -2304, y: -135, width: 2048, height: 1190 });
  assert.equal(first.maximized, false);
  assert.equal(first.state.manualZoom, 1);
  const other = restoreWindow(screens());
  assert.deepEqual(other.bounds, { x: 384, y: 158, width: 3072, height: 1785 });
  assert.equal(other.state.manualZoom, 1);
});

test('优先上次屏，工作区迁移后保留偏移，变小时收回工作区；拔屏恢复另一屏', () => {
  const screen = screens();
  const restored = restoreWindow(screen, saved);
  assert.deepEqual(restored.bounds, leftBounds);
  assert.equal(restored.state.manualZoom, 1.25);
  screen.connected = [{ id: left.id, workArea: { x: 20, y: 50, width: 1000, height: 700 } }];
  assert.deepEqual(restoreWindow(screen, saved).bounds, { x: 60, y: 50, width: 960, height: 700 });
  screen.connected = [right];
  const fallback = restoreWindow(screen, saved);
  assert.equal(fallback.state.lastDisplayId, 0);
  assert.equal(fallback.maximized, true);
  assert.deepEqual(fallback.bounds, { x: 230, y: 100, width: 1840, height: 1200 });
  assert.deepEqual(fallback.state.displays[7], b);
});

test('跨屏拖动不强改外框，分别记住两屏正常矩形和最大化，最小化关闭不污染状态', () => {
  const screen = screens();
  const win = windowStub();
  const { state, bounds } = restoreWindow(screen, saved);
  const remember = trackWindow(screen, win, state, bounds);
  const before = win.writes;
  win.normal = { ...leftBounds, width: 1110 };
  win.emit('resized');
  win.normal = { x: 400, y: 150, width: 1440, height: 990 };
  win.emit('move');
  assert.equal(state.lastDisplayId, 7);
  win.emit('moved');
  win.maximize();
  win.minimized = true;
  win.normal = { x: -32000, y: -32000, width: 0, height: 0 };
  remember();
  assert.equal(win.writes, before);
  assert.equal(state.lastDisplayId, 0);
  assert.deepEqual(state.displays[7], { ...b, width: 1110 });
  assert.deepEqual(state.displays[0], { x: 400, y: 150, width: 1440, height: 990, maximized: true });
  assert.equal(state.manualZoom, 1.25);
  assert.equal(restoreWindow(screens(left), state).maximized, true);
});

test('系统直接移动最大化窗口时，上一屏的还原矩形不覆盖新屏', () => {
  const screen = screens();
  const win = windowStub();
  const { state, bounds } = restoreWindow(screen, saved);
  trackWindow(screen, win, state, bounds);
  win.maximize();
  win.maxBounds = right.workArea;
  win.emit('moved');
  assert.equal(state.lastDisplayId, 0);
  assert.deepEqual(state.displays[0], a);
  assert.deepEqual(state.displays[7], { ...b, maximized: true });
});

test('热拔屏只接回离屏窗口，窗口关闭释放屏幕监听', () => {
  const screen = screens();
  const win = windowStub();
  const { state, bounds } = restoreWindow(screen, saved);
  trackWindow(screen, win, state, bounds);
  const before = win.writes;
  screen.connected = [right];
  screen.emit('display-removed');
  assert.deepEqual(win.getBounds(), right.workArea);
  assert.equal(state.lastDisplayId, 0);
  assert.deepEqual(state.displays[7], b);
  screen.emit('display-removed');
  assert.equal(win.writes, before + 1);
  win.emit('closed');
  assert.equal(screen.listenerCount('display-removed'), 0);
});

test('最大化边框延伸到邻屏，最小化期间拔屏后仍能还原到可用屏', () => {
  const screen = screens();
  const win = windowStub();
  const { state, bounds } = restoreWindow(screen, saved);
  trackWindow(screen, win, state, bounds);
  win.maximize();
  win.maxBounds = { ...left.workArea, width: left.workArea.width + 8 };
  win.minimized = true;
  screen.connected = [right];
  screen.emit('display-removed');
  assert.equal(state.lastDisplayId, left.id);
  win.minimized = false;
  win.emit('restore');
  assert.equal(state.lastDisplayId, right.id);
  assert.deepEqual(state.displays[right.id], a);
  assert.deepEqual(win.getBounds(), right.workArea);
});

test('双边取整在显示前只校准一次，保存和重开保持同一尺寸', () => {
  const screen = screens(left);
  const { state, bounds } = restoreWindow(screen);
  const win = Object.assign(new EventEmitter(), {
    writes: 0, isMinimized: () => false, isFullScreen: () => false, isMaximized: () => false,
    getNormalBounds() { return this.normal; },
    setBounds(b) { this.writes++; this.normal = { ...b, width: b.width + 2, height: b.height + 1 }; },
  });
  const remember = trackWindow(screen, win, state, bounds);
  remember();
  assert.equal(win.writes, 2);
  assert.deepEqual(win.normal, bounds);
  assert.deepEqual(restoreWindow(screen, state).bounds, bounds);
});

test('分数 DPI 读回外框的取整误差不会随重开累积', () => {
  const screen = screens();
  let previous = saved;
  for (let i = 0; i < 5; i++) {
    const win = windowStub();
    win.setBounds = rect => { win.normal = { ...rect, width: rect.width + 1 }; };
    const { state, bounds } = restoreWindow(screen, previous);
    const remember = trackWindow(screen, win, state, bounds);
    win.maximize();
    win.unmaximize();
    remember();
    assert.deepEqual(state.displays[7], b);
    win.emit('closed');
    previous = state;
  }
});

test('损坏的屏幕记录单独丢弃，不影响其他屏，也不退回旧 zoom', () => {
  const result = restoreWindow(screens(), { ...saved, displays: { 0: a, 7: { ...b, width: -1 } }, manualZoom: 0, zoom: 2 });
  assert.deepEqual(result.state.displays, { 0: a });
  assert.equal(result.state.manualZoom, 1);
  assert.deepEqual(result.bounds, restoreWindow(screens(left)).bounds);
});
