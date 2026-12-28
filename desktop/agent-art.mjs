import { randomUUID } from 'node:crypto';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isId } from '../runtime/history.mjs';
import { fromMainFrame } from '../runtime/ipc.cjs';
import { createPreview } from '../runtime/preview.mjs';

// Use the same file identity, link and format checks for picks and saved PNGs.
async function imageBytes(path) {
  const preview = createPreview();
  try {
    const { handle } = await preview.grantImage(path);
    const { dataUrl } = await preview.read(handle);
    return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
  } finally {
    preview.clear();
  }
}

function thumbnail(nativeImage, bytes, kind) {
  let image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) throw new Error('Invalid image');
  let { width, height } = image.getSize();
  if (kind === 'avatar') {
    const side = Math.min(width, height);
    image = image.crop({ x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2),
      width: side, height: side });
    width = height = side;
  }
  // Even an incompressible 960px square PNG fits back through grantImage.
  const scale = (kind === 'avatar' ? 256 : 960) / Math.max(width, height);
  if (scale < 1) {
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
    image = image.resize({ width, height, quality: 'best' });
  }
  // Never let toPNG reuse an original encoded representation (EXIF, text, etc.).
  const pixels = image.toBitmap();
  if (!pixels.length || pixels.length !== width * height * 4) throw new Error('Invalid pixels');
  const png = nativeImage.createFromBitmap(pixels, { width, height }).toPNG();
  if (!png.length) throw new Error('PNG unavailable');
  return new Uint8Array(png);
}

async function save(path, bytes, check) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  const file = await open(tmp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
    check();
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

export function bindAgentArt({ ipcMain, dialog, nativeImage }, win, url, root, registry) {
  const wc = win.webContents;
  const writing = new Set();
  let picking = false, closed = false, epoch = 0;
  function invalidate() { epoch++; }
  wc.on('did-start-loading', invalidate);
  wc.on('render-process-gone', invalidate);
  win.once('closed', () => {
    closed = true;
    wc.off('did-start-loading', invalidate);
    wc.off('render-process-gone', invalidate);
    ipcMain.removeHandler('fold:art');
  });

  ipcMain.handle('fold:art', async (event, agentId, kind, op) => {
    const ticket = epoch;
    const trusted = () => !closed && ticket === epoch && fromMainFrame(event, wc, url);
    const known = () => registry.hasAgent(agentId);
    function check() {
      if (!trusted() || !known()) throw new Error('Stale request');
    }
    try {
      if (!trusted()) return { error: 'FORBIDDEN' };
      if (!isId(agentId) || !['avatar', 'cover'].includes(kind) || !['read', 'pick', 'reset'].includes(op)) {
        return { error: 'INVALID' };
      }
      if (!known()) return { error: 'FORBIDDEN' };
      // Flat names: no agent-controlled directory or intermediate symlink.
      const path = join(root, `agent-art-${agentId}-${kind}.png`);
      if (op === 'read') {
        if (!(await lstat(root)).isDirectory()) return { error: 'UNAVAILABLE' };
        let bytes;
        try {
          bytes = new Uint8Array(await imageBytes(path));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          bytes = null;
        }
        check();
        return { bytes };
      }

      // Reads can still show the committed image while the native picker is open.
      const pick = op === 'pick';
      if (writing.has(path) || (pick && picking)) return { error: 'BUSY' };
      writing.add(path);
      if (pick) picking = true;
      try {
        let bytes = null;
        if (pick) {
          const choice = await dialog.showOpenDialog(win, {
            properties: ['openFile'], filters: [{ name: 'PNG / JPEG', extensions: ['png', 'jpg', 'jpeg'] }],
          });
          check();
          if (choice.canceled || choice.filePaths.length !== 1) return null;
          bytes = thumbnail(nativeImage, await imageBytes(choice.filePaths[0]), kind);
        }
        if (!(await lstat(root)).isDirectory()) return { error: 'UNAVAILABLE' };
        check();
        if (pick) await save(path, bytes, check);
        else await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
        return { bytes };
      } finally {
        writing.delete(path);
        if (pick) picking = false;
      }
    } catch {
      return { error: 'UNAVAILABLE' };
    }
  });
}
