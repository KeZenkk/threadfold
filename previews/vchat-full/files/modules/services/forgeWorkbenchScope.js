'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { isApplicationPageUrl } = require('../ipc/applicationSender');

function readConfig(file) {
    try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 512 * 1024) return null;
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn('[V工程] 无法读取工作区登记', error.code || error.name);
        return null;
    }
}

function mergeWorkspaceList(root, base) {
    const config = readConfig(path.join(root, 'forge-host.json'));
    if (config?.enabled !== true || !Array.isArray(config.workspaces)) return base;
    const dir = typeof config.stateDir === 'string' && path.isAbsolute(config.stateDir)
        ? config.stateDir : path.join(root, 'forge-state');
    const rows = readConfig(path.join(dir, 'workspaces.json'));
    if (!Array.isArray(rows)) return base;
    const valid = w => w && typeof w.path === 'string' && path.isAbsolute(w.path)
        && typeof w.alias === 'string' && w.alias.trim();
    const key = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
    const alias = w => w.alias.trim().toLowerCase();
    const allowed = new Map(config.workspaces.filter(w => valid(w) && w.enabled === true).map(w => [alias(w), key(w.path)]));
    // Explicitly disabled entries in the user settings take precedence.
    const paths = new Set(base.filter(valid).map(w => key(w.path)));
    const ids = new Set(base.map(w => w.id));
    const names = new Set(base.filter(valid).map(alias));
    const list = base.slice();
    for (const w of rows) {
        if (!valid(w) || w.enabled !== true || typeof w.id !== 'string' || !w.id) continue;
        const name = alias(w), p = key(w.path);
        if (allowed.get(name) !== p || ids.has(w.id) || paths.has(p) || names.has(name)) continue;
        list.push({ id: w.id, alias: name, path: path.resolve(w.path), enabled: true });
        ids.add(w.id); paths.add(p); names.add(name);
    }
    return list;
}

// Wrap only the existing, already sender-guarded Git/source handlers. No global mode switch.
function createForgeWorkbenchScope(root, base) {
    const workbench = new AsyncLocalStorage();
    return {
        service: {
            list() {
                const list = base.list();
                return workbench.getStore() ? mergeWorkspaceList(root, list) : list;
            },
            getActiveWorkspaceId: () => base.getActiveWorkspaceId?.() || null,
        },
        wrap(ipc) {
            return {
                removeHandler: channel => ipc.removeHandler(channel),
                handle: (channel, fn) => ipc.handle(channel, (event, ...args) => {
                    const allowed = isApplicationPageUrl(event.senderFrame?.url, ['ProjectForgemodules/projectforge.html']);
                    return workbench.run(allowed, () => fn(event, ...args));
                }),
            };
        },
    };
}
module.exports = { createForgeWorkbenchScope };
