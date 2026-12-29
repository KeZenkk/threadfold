'use strict';

// Trusted Electron main-process entry only. Pass policy, never credentials.
// The slot exists only during synchronous evaluation of the real desktop entry.
let pending, consumed = false;
let check;
function start(policy, offline) {
    const { app } = require('electron');
    if (process.type !== 'browser' || process.platform !== 'win32' || !app || app.isReady() || app.isPackaged ||
        consumed || pending || !policy || Object.getPrototypeOf(policy) !== Object.prototype ||
        require.cache[require.resolve('../../../main.js')]) throw Error('INVALID_HELIUM_BOOTSTRAP');
    pending = Object.freeze({ ...policy });
    check = offline;
    try {
        require('../../../main.js');
        if (!consumed) throw Error('INVALID_HELIUM_BOOTSTRAP');
    } finally {
        check = undefined;
        pending = undefined;
    }
}
function takePolicy() {
    if (consumed) throw Error('INVALID_HELIUM_BOOTSTRAP');
    consumed = true;
    const policy = pending;
    pending = undefined;
    return policy;
}
module.exports = Object.freeze({ start, takePolicy, offline: () => consumed ? check : undefined });
