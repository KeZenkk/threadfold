'use strict';

// Electron 已给出 DIP。保存相对工作区的偏移，换主屏或重排屏幕后仍能定位。
const minSize = 480;
function placement({ workArea: area }, frame) {
  const width = Math.min(area.width, Math.max(minSize, frame?.width ?? Math.round(area.width * 0.80)));
  const height = Math.min(area.height, Math.max(minSize, frame?.height ?? Math.round(area.height * 0.85)));
  const offset = (value, space) => Math.max(0, Math.min(space, value ?? Math.round(space / 2)));
  return {
    x: area.x + offset(frame?.x, area.width - width),
    y: area.y + offset(frame?.y, area.height - height),
    width, height,
  };
}

function restoreWindow(screen, saved) {
  const displays = {};
  for (const [id, frame] of Object.entries(saved?.displays ?? {})) {
    if (Number.isSafeInteger(Number(id)) &&
        Number.isSafeInteger(frame?.x) && Number.isSafeInteger(frame.y) &&
        Number.isSafeInteger(frame.width) && frame.width > 0 &&
        Number.isSafeInteger(frame.height) && frame.height > 0 && typeof frame.maximized === 'boolean') {
      displays[id] = frame;
    }
  }
  const target = screen.getAllDisplays().find(d => d.id === saved?.lastDisplayId) ??
    screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const frame = displays[target.id];
  // 旧 zoom 可能来自屏幕分辨率推算，不能作为用户偏好迁移。
  const manualZoom = Number.isFinite(saved?.manualZoom) && saved.manualZoom > 0 ? saved.manualZoom : 1;
  return {
    state: { displays, lastDisplayId: target.id, manualZoom },
    bounds: placement(target, frame), maximized: frame?.maximized ?? false,
    minWidth: Math.min(minSize, target.workArea.width), minHeight: Math.min(minSize, target.workArea.height),
  };
}

function trackWindow(screen, win, state, bounds) {
  // Windows 分数 DPI 下构造器和 setBounds 取整不同。显示前校准一次，
  // 未移动/缩放过的还原矩形沿用输入值，避免每次重开又增大几个 DIP。
  win.setBounds(bounds);
  let initial = win.getNormalBounds();
  // On fractional DPI, Windows can round both edges outwards. Correct the
  // measured error once, before listeners or display; never chase resize events.
  const dw = initial.width - bounds.width, dh = initial.height - bounds.height;
  if (Math.abs(dw) > 1 || Math.abs(dh) > 1) {
    win.setBounds({ ...bounds, width: Math.max(1, bounds.width - dw), height: Math.max(1, bounds.height - dh) });
    initial = win.getNormalBounds();
  }
  function remember() {
    if (win.isMinimized() || win.isFullScreen()) return;
    const maximized = win.isMaximized();
    let normal = win.getNormalBounds();
    if (normal.x === initial.x && normal.y === initial.y &&
        normal.width === initial.width && normal.height === initial.height) normal = bounds;
    const target = screen.getDisplayMatching(maximized ? win.getBounds() : normal);
    // 系统快捷键可直接将最大化窗口移屏，原还原矩形可能仍属于上一屏。
    if (maximized && screen.getDisplayMatching(normal).id !== target.id) {
      normal = placement(target, state.displays[target.id]);
    }
    state.lastDisplayId = target.id;
    state.displays[target.id] = {
      x: normal.x - target.workArea.x, y: normal.y - target.workArea.y,
      width: normal.width, height: normal.height, maximized,
    };
  }

  // 不在 move/resize 过程中改写外框。拔屏时也只接回系统未安置的离屏窗口。
  function recover() {
    if (win.isMinimized()) {
      win.once('restore', recover);
      return;
    }
    const b = win.getBounds();
    const maximized = win.isMaximized();
    if (screen.getAllDisplays().some(({ workArea: a }) => {
      // 最大化时系统边框可溢到邻屏，不能把这条边当成仍可见的窗口。
      if (maximized) {
        const x = b.x + b.width / 2, y = b.y + b.height / 2;
        return x >= a.x && x < a.x + a.width && y >= a.y && y < a.y + a.height;
      }
      return b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y;
    })) return;
    const target = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const frame = state.displays[target.id];
    if (maximized) win.unmaximize();
    win.setBounds(placement(target, frame));
    if (frame?.maximized) win.maximize();
    remember();
  }
  for (const event of ['moved', 'resized', 'maximize', 'unmaximize']) win.on(event, remember);
  screen.on('display-removed', recover);
  win.once('closed', () => screen.removeListener('display-removed', recover));
  remember();
  return remember;
}

module.exports = { restoreWindow, trackWindow };
