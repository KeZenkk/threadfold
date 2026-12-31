'use strict';
const { BrowserWindow, screen } = require('electron');
const path = require('node:path');
const windows = require('./windowService');
const { PRELOAD_ROLES, resolveProjectPreload } = require('./preloadPaths');
const action = 'open-project-forge-window';
const appId = 'project-forge';
let opening;

async function openWorkbench(mainWindow, children) {
    windows.register(appId, { owner: 'threadfold' });
    const current = windows.getWindow(appId);
    if (current) {
        await windows.focus(appId);
        return { success: true, appId };
    }
    const root = path.resolve(__dirname, '../..');
    const { workArea } = screen.getDisplayMatching(mainWindow.getBounds());
    const width = Math.min(workArea.width, 1400);
    const height = Math.min(workArea.height, 900);
    const win = new BrowserWindow({
        x: Math.round(workArea.x + (workArea.width - width) / 2),
        y: Math.round(workArea.y + (workArea.height - height) / 2),
        width, height, minWidth: 800, minHeight: 540, frame: false, show: false,
        title: 'V工程 · 施工台', backgroundColor: '#131c20',
        webPreferences: { preload: resolveProjectPreload(root, PRELOAD_ROLES.UTILITY),
            contextIsolation: true, nodeIntegration: false, sandbox: false },
    });
    windows.attachWindow(appId, win);
    children.push(win);
    win.once('closed', () => {
        const index = children.indexOf(win);
        if (index !== -1) children.splice(index, 1);
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    try {
        await win.loadFile(path.join(root, 'ProjectForgemodules/projectforge.html'));
        if (win.isDestroyed()) return { success: false, cancelled: true };
        win.show();
        return { success: true, appId };
    } catch (error) {
        if (!win.isDestroyed()) win.destroy();
        throw error;
    }
}

function launch(mainWindow, children) {
    if (!opening) opening = openWorkbench(mainWindow, children).finally(() => { opening = null; });
    return opening;
}
module.exports = { action, launch };
