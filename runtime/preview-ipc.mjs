import { fromMainFrame } from './ipc.cjs';
import { createPreview } from './preview.mjs';

export function previewBridge(ipc, win, url, dialog) {
  const wc = win.webContents;
  const preview = createPreview();
  let epoch = 0, picking = false, disposed = false;
  function reset() {
    epoch++;
    preview.clear();
  }
  wc.on('did-start-loading', reset);
  wc.on('render-process-gone', reset);
  ipc.handle('fold:preview', async (event, input) => {
    if (disposed || !fromMainFrame(event, wc, url)) return { error: 'FORBIDDEN' };
    const op = input?.op;
    if (op === 'clear' && input.v === 1 && Object.keys(input).length === 2) {
      reset();
      return true;
    }
    const image = op === 'pickImage';
    const picker = image || op === 'pickWorkspace';
    if (input?.v !== 1 || Object.keys(input).length !== (picker ? 2 : 3) ||
        (!picker && (!['list', 'read', 'revoke'].includes(op) || typeof input.handle !== 'string' || input.handle.length > 80))) {
      return { error: 'INVALID' };
    }
    const ticket = epoch;
    const denied = { error: 'UNAVAILABLE' };
    try {
      if (!picker) {
        const result = await preview[op](input.handle);
        return ticket === epoch ? result : denied;
      }
      if (picking) return { error: 'BUSY' };
      picking = true;
      try {
        const choice = await dialog.showOpenDialog(win, image ? {
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'PNG / JPEG / WebP / GIF', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
        } : { properties: ['openDirectory'] });
        if (ticket !== epoch) return denied;
        if (choice.canceled || !choice.filePaths.length || (!image && choice.filePaths.length !== 1)) return null;
        if (image && choice.filePaths.length > 1) {
          const items = [];
          for (const p of choice.filePaths.slice(0, 8)) items.push(await preview.grantImage(p));
          return ticket === epoch ? { items } : denied;
        }
        const grant = await (image ? preview.grantImage : preview.grantWorkspace)(choice.filePaths[0]);
        return ticket === epoch ? grant : denied;
      } finally {
        picking = false;
      }
    } catch {
      return denied;
    }
  });
  return () => {
    disposed = true;
    reset();
    wc.off('did-start-loading', reset);
    wc.off('render-process-gone', reset);
    ipc.removeHandler('fold:preview');
  };
}
