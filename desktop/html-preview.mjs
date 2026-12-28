import { randomUUID } from 'node:crypto';
import { fromMainFrame } from '../runtime/ipc.cjs';

const channel = 'fold:html-preview';
const inlineChannel = 'fold:html-inline';
const captureChannel = 'fold:html-capture';
const streamChannel = 'fold:html-stream';
const ackChannel = 'fold:html-stream-ack';
const scheme = 'fold-preview';
const page = `${scheme}://local/index.html`;
const title = 'HTML 预览 · 不受信任的内容';
const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
  // A response policy, not an editable <meta>. No allow-same-origin, forms,
  // downloads, modals, popups, eval, blob/data URLs or external resources.
  'Content-Security-Policy': [
    'sandbox allow-scripts', "default-src 'none'", "base-uri 'none'", "form-action 'none'",
    "frame-ancestors 'none'", "frame-src 'none'", "object-src 'none'", "worker-src 'none'",
    "connect-src 'none'", "webrtc 'block'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  ].join('; '),
};
const prevent = event => event.preventDefault();
const deny = () => false;
const rejectPermission = (_, __, reply) => reply(false);
const rejectCapture = (_, reply) => reply(null);

// Runs before parsing, in the preview's main world only (including initial
// empty child documents). ICE isn't a fetch and isn't fenced by connect-src.
// No application objects, IPC, or user text cross this boundary.
function restrictDocument() {
  function hide(target, name) {
    if (name in target) Object.defineProperty(target, name, {
      configurable: false, writable: false, value: undefined,
    });
  }
  for (const name of [
    'RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCIceTransport', 'WebTransport',
    'WebSocket', 'WebSocketStream', 'Worker', 'SharedWorker', 'showOpenFilePicker',
    'showSaveFilePicker', 'showDirectoryPicker', 'print',
  ]) hide(window, name);
  hide(HTMLInputElement.prototype, 'files');
  hide(DragEvent.prototype, 'dataTransfer');
  hide(InputEvent.prototype, 'dataTransfer');
  hide(ClipboardEvent.prototype, 'clipboardData');
  for (const type of ['dragstart', 'dragover', 'drop', 'paste', 'copy', 'cut']) {
    window.addEventListener(type, event => event.preventDefault(), true);
  }
}

// Only the inline main frame's isolated world runs this code. No CDP binding,
// preload, DOM messages or functions in the page's script world.
function observeHeight() {
  const root = document.documentElement;
  let width, viewport, scale, measured, candidate, frame, deliver;
  function measure() {
    frame = 0;
    // Resizing the native view also changes vh, percentage heights and media
    // queries. Record that layout as the new baseline, not another request.
    const feedback = width === innerWidth && scale === devicePixelRatio && viewport !== innerHeight;
    width = innerWidth;
    viewport = innerHeight;
    scale = devicePixelRatio;
    // scrollHeight alone has a viewport floor, so it cannot shrink a card.
    const flow = root.getBoundingClientRect().height;
    const overflow = root.scrollHeight;
    // Fractional DPI can add one float32 ULP to integer CSS heights.
    const natural = Math.ceil(Math.max(flow - flow * 2 ** -23, overflow > viewport ? overflow : 0));
    // WM_SIZE carries physical dimensions in unsigned words. Keep oversized
    // documents scrollable inside the guest rather than overflow a native view.
    const height = Math.min(natural, Math.floor(0xffff / scale));
    // Paint the initial size immediately. A continuously animating box should
    // not force a native resize and a full chat reflow on every frame.
    if (feedback || !height || height === measured) {
      candidate = undefined;
      measured = height;
      return;
    }
    if (measured !== undefined && candidate !== height) {
      candidate = height;
      return schedule();
    }
    candidate = undefined;
    measured = height;
    deliver(height);
    deliver = null;
  }
  function schedule() {
    if (deliver) frame ||= requestAnimationFrame(measure);
  }
  const observer = new ResizeObserver(schedule);
  observer.observe(root);
  if (document.body) observer.observe(document.body);
  addEventListener('resize', schedule);
  // A single outstanding read provides backpressure. Recheck on rearm in
  // case the document changed while the previous result was in flight.
  globalThis.nextHeight = () => new Promise(resolve => {
    deliver = resolve;
    schedule();
  });
  return nextHeight();
}

// Electron retains in-memory sessions for the lifetime of the app. A slot is
// never shared by live windows, nor recycled until cleanup succeeds.
const available = [];
async function release(session, partition) {
  await session.closeAllConnections();
  await session.clearData();
  await session.clearHostResolverCache();
  available.push(partition);
}

async function openPreview({ BrowserWindow, View, WebContentsView }, parent, source, active, slot) {
  const partition = available.pop() ?? `fold-preview-${randomUUID()}`;
  const webPreferences = {
      partition, sandbox: true, contextIsolation: true, webSecurity: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      webviewTag: false, plugins: false, devTools: false, disableDialogs: true,
      spellcheck: false, navigateOnDragDrop: false, allowRunningInsecureContent: false,
      experimentalFeatures: false, images: false, backgroundThrottling: false,
  };
  const clip = slot && new View();
  const child = slot ? new WebContentsView({ webPreferences }) : new BrowserWindow({
    parent, title, show: false, width: 900, height: 680, fullscreenable: false, webPreferences,
  });
  const wc = child.webContents;
  const session = wc.session;
  const debug = wc.debugger;
  const cleanup = [];
  let stopped = false, shown = false, owned = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    source = null;
    if (slot) {
      slot.setStream?.(false);
      if (!wc.isDestroyed()) wc.close();
    } else if (!child.isDestroyed()) child.destroy();
  }
  function listen(emitter, name, fn) {
    emitter.on(name, fn);
    cleanup.push(() => emitter.removeListener(name, fn));
  }
  async function watchSize() {
    const { frameTree } = await debug.sendCommand('Page.getFrameTree');
    const { executionContextId: contextId } = await debug.sendCommand('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
    });
    let expression = `(${observeHeight.toString()})()`;
    while (!stopped) {
      const { result } = await debug.sendCommand('Runtime.evaluate', {
        contextId, expression, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: false,
      });
      if (stopped) return;
      if (!Number.isSafeInteger(result.value) || result.value <= 0) return stop();
      parent.webContents.send('fold:html-size', slot.id, result.value);
      expression = 'nextHeight()';
    }
  }
  active.add(stop);
  wc.once('destroyed', () => {
    if (slot) {
      if (shown && !parent.isDestroyed()) parent.contentView.removeChildView(clip);
      slot.release();
    }
    stopped = true;
    source = null;
    active.delete(stop);
    for (const remove of cleanup.reverse()) remove();
    if (owned) void release(session, partition).catch(() => {});
  });
  try {
    if (session.isPersistent() || session === parent.webContents.session) return false;
    owned = true;
    if (slot) {
      slot.stop = stop;
      clip.addChildView(child);
      clip.setVisible(false);
      let lastSlice = null, lastFullBox = null;
      let streaming = false, frameInFlight = false, frameSession, ackTimer;
      const ack = sessionId => debug.sendCommand('Page.screencastFrameAck', { sessionId }).catch(() => {});
      slot.ackFrame = sessionId => {
        if (!frameInFlight || sessionId !== frameSession) return;
        frameInFlight = false;
        clearTimeout(ackTimer);
        void ack(sessionId);
      };
      listen(debug, 'message', (_, method, params) => {
        if (method !== 'Page.screencastFrame') return;
        const { sessionId } = params;
        if (!streaming || stopped || frameInFlight || !lastFullBox || parent.isDestroyed()) {
          void ack(sessionId);
          return;
        }
        frameInFlight = true;
        frameSession = sessionId;
        ackTimer = setTimeout(() => slot.ackFrame(sessionId), 250);
        parent.webContents.send('fold:html-frame', {
          id: slot.id, sessionId, bytes: Buffer.from(params.data, 'base64'), ...lastFullBox,
        });
      });
      cleanup.push(() => clearTimeout(ackTimer));
      slot.setStream = async enable => {
        if (streaming === enable || (enable && stopped)) return;
        streaming = enable;
        if (enable) {
          await debug.sendCommand('Page.startScreencast', { format: 'jpeg', quality: 80, everyNthFrame: 2 }).catch(() => {});
        } else {
          frameInFlight = false;
          clearTimeout(ackTimer);
          void debug.sendCommand('Page.stopScreencast').catch(() => {});
        }
      };
      slot.place = rect => {
        if (stopped) return;
        if (!rect) {
          lastSlice = null;
          return clip.setVisible(false);
        }
        const zoom = parent.webContents.getZoomFactor();
        const [x, y, width, height, top, bottom, minX = 0, maxX = Infinity] = rect.map(n => Math.round(n * zoom));
        const [w, h] = parent.getContentSize();
        const left = Math.max(0, x, minX), start = Math.max(0, y, top);
        const right = Math.min(w, x + width, maxX), end = Math.min(h, y + height, bottom);
        if (right <= left || end <= start) {
          lastSlice = null;
          return clip.setVisible(false);
        }
        const visW = right - left, visH = end - start;
        clip.setBounds({ x: left, y: start, width: visW, height: visH });
        const fullHeight = Math.ceil(rect[3] * zoom * (1 - 2 ** -23));
        child.setBounds({ x: x - left, y: y - start, width, height: fullHeight });
        if (wc.getZoomFactor() !== zoom) wc.setZoomFactor(zoom);
        void slot.setStream(false);
        clip.setVisible(true);
        lastFullBox = {
          offsetX: x / zoom - rect[0], offsetY: y / zoom - rect[1],
          sliceW: width / zoom, sliceH: fullHeight / zoom,
        };
        lastSlice = {
          capRect: { x: left - x, y: start - y, width: visW, height: visH },
          offsetX: left / zoom - rect[0],
          offsetY: start / zoom - rect[1],
          sliceW: visW / zoom,
          sliceH: visH / zoom,
        };
      };
      slot.capture = async () => {
        if (stopped || !lastSlice || !clip.getVisible() || wc.isDestroyed()) return null;
        const snap = lastSlice;
        let timer;
        try {
          const image = await Promise.race([
            wc.capturePage(snap.capRect),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), 120); }),
          ]);
          if (!image || image.isEmpty() || stopped) return null;
          const bytes = image.toJPEG(94);
          if (!bytes?.byteLength) return null;
          return {
            bytes,
            offsetX: snap.offsetX,
            offsetY: snap.offsetY,
            sliceW: snap.sliceW,
            sliceH: snap.sliceH,
          };
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      };
    } else child.setMenu(null);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect',
      'will-attach-webview', 'will-prevent-unload', 'page-title-updated', 'context-menu',
      'content-bounds-updated', 'console-message']) {
      listen(wc, name, prevent);
    }
    listen(wc, 'render-process-gone', stop);
    listen(wc, 'unresponsive', stop);
    listen(wc, 'frame-created', (_, details) => {
      try {
        if (details.frame.parent === null) return;
      } catch { /* The frame may have disappeared before delivery. */ }
      stop();
    });
    async function primeRenderer() {
      // Commit an inert document first: Chromium does not service Page commands
      // on a newly constructed target until its first renderer is live.
      await wc.loadURL('about:blank');
      if (stopped) return;
      // Block attempts in will-navigate. A cancelled link also emits
      // did-start-navigation, so only an unexpected commit ends the preview.
      let committed = false;
      listen(wc, 'did-navigate', (_, target) => {
        if (committed || target !== page) stop();
        committed = true;
      });
      listen(session, 'will-download', prevent);
      listen(session, 'preconnect', prevent);
      session.setPermissionCheckHandler(deny);
      session.setPermissionRequestHandler(rejectPermission);
      session.setDevicePermissionHandler(deny);
      session.setDisplayMediaRequestHandler(rejectCapture);
      session.enableNetworkEmulation({ offline: true });
    }
    async function verifyProxy() {
      // Resource hints can bypass webRequest. Don't inherit system/PAC settings
      // or resolve target hosts locally. SOCKS5, reserved port 0, no DIRECT
      // fallback or implicit loopback bypass; check the fixed rule locally.
      await session.setProxy({
        mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:0', proxyBypassRules: '<-loopback>',
      });
      if (stopped) return;
      return session.resolveProxy('https://preview.invalid/');
    }
    const [, proxy] = await Promise.all([primeRenderer(), verifyProxy()]);
    if (stopped || proxy !== 'SOCKS5 127.0.0.1:0') return false;
    session.webRequest.onBeforeRequest((request, reply) => {
      const allowed = source !== null && request.resourceType === 'mainFrame' &&
        request.url === page && request.method === 'GET';
      reply({ cancel: !allowed });
    });
    cleanup.push(() => session.webRequest.onBeforeRequest(null));
    session.protocol.handle(scheme, request => {
      if (source === null || request.method !== 'GET' || request.url !== page) return Response.error();
      const document = new Response(source, { headers });
      source = null;
      return document;
    });
    cleanup.push(() => session.protocol.unhandle(scheme));

    // The file input chooser isn't an Electron permission request. Require
    // Chromium's native interception before handing it any untrusted bytes.
    debug.attach('1.3');
    listen(debug, 'detach', stop);
    await debug.sendCommand('Page.enable');
    await Promise.all([
      debug.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true }),
      debug.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
        source: `(${restrictDocument.toString()})();`,
      }),
    ]);
    if (stopped) return false;
    await wc.loadURL(page);
    if (stopped || source !== null || wc.getURL() !== page) return false;
    if (slot) {
      parent.contentView.addChildView(clip, 0);
      slot.place(slot.rect);
      void watchSize().catch(stop);
    } else child.show();
    shown = true;
    return !stopped;
  } finally {
    if (!shown) stop();
  }
}

export function bindHtmlPreview(host, win, url) {
  const { ipcMain, dialog } = host;
  const slots = new Map();
  const wc = win.webContents;
  const active = new Set();
  let pending, disposed = false;
  function reset() {
    pending?.abort();
    pending = undefined;
    for (const stop of active) stop();
    slots.clear();
  }
  function navigate(details) {
    if (details.isMainFrame) reset();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    ipcMain.removeHandler(channel);
    ipcMain.removeHandler(inlineChannel);
    ipcMain.removeHandler(captureChannel);
    ipcMain.removeHandler(streamChannel);
    ipcMain.removeListener(ackChannel, onFrameAck);
    win.removeListener('close', reset);
    win.removeListener('closed', dispose);
    wc.removeListener('did-start-navigation', navigate);
    wc.removeListener('render-process-gone', reset);
    wc.removeListener('destroyed', dispose);
    reset();
  }
  const authorized = event => !disposed && !win.isDestroyed() && !wc.isDestroyed() &&
    fromMainFrame(event, wc, url) && wc.getURL() === url && !wc.isLoadingMainFrame();
  function onFrameAck(event, id, sessionId) {
    if (authorized(event)) slots.get(id)?.ackFrame?.(sessionId);
  }
  ipcMain.on(ackChannel, onFrameAck);
  ipcMain.handle(streamChannel, async (event, id, enable) => {
    if (!authorized(event) || typeof enable !== 'boolean') return;
    await slots.get(id)?.setStream?.(enable);
  });
  ipcMain.handle(captureChannel, async (event, id) => {
    if (!authorized(event) || typeof id !== 'string') return null;
    return await slots.get(id)?.capture?.() ?? null;
  });
  ipcMain.handle(inlineChannel, async (event, id, rect, source) => {
    if (!authorized(event) || typeof id !== 'string') return false;
    const current = slots.get(id);
    if (rect === null) {
      slots.delete(id);
      current?.stop();
      return true;
    }
    if (!Array.isArray(rect) || (rect.length !== 6 && rect.length !== 8) || !rect.every(Number.isFinite)) return false;
    if (current) {
      current.rect = rect;
      current.place?.(rect);
      return true;
    }
    if (typeof source !== 'string' || !source.trim()) return false;
    const slot = { id, rect, release() { if (slots.get(id) === slot) slots.delete(id); } };
    slots.set(id, slot);
    try {
      return await openPreview(host, win, source, active, slot);
    } catch {
      slot.release();
      return false;
    }
  });
  ipcMain.handle(channel, async (event, source) => {
    const trusted = () => authorized(event);
    try {
      if (!trusted()) return { error: '请求未获授权。' };
      if (typeof source !== 'string' || !source.trim()) return { error: '没有可预览的 HTML。' };
      if (pending) return { error: '请先处理当前预览确认。' };
      const controller = pending = new AbortController();
      try {
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning', title: '运行 HTML 预览？', message: '只运行你已检查并信任的代码。',
          detail: '将在独立窗口运行内联脚本。内容可能伪装界面或占用大量资源，请勿输入敏感信息。',
          buttons: ['取消', '运行预览'], defaultId: 0, cancelId: 0, signal: controller.signal,
        });
        if (response !== 1 || controller.signal.aborted || !trusted()) return { error: '已取消预览。' };
      } finally {
        if (pending === controller) pending = undefined;
      }
      if (await openPreview(host, win, source, active)) return { ok: true };
    } catch { /* Never surface source, renderer errors, or local paths. */ }
    return { error: '无法安全打开 HTML 预览。' };
  });
  win.on('close', reset);
  win.once('closed', dispose);
  wc.on('did-start-navigation', navigate);
  wc.on('render-process-gone', reset);
  wc.once('destroyed', dispose);
  return dispose;
}
