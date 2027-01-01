'use strict';
const path = require('node:path');
let binding;

// Called only inside the history owner's retry loop, after rechecking both files.
// Never retry a failed journal, a custom I/O adapter, or an unrelated operation here.
exports.withSharedReader = async function withSharedReader(tmp, dest, failure) {
    if (process.platform !== 'win32' || !Number.isInteger(failure?.errno) ||
        failure.syscall !== 'rename' || failure.path !== tmp || failure.dest !== dest ||
        !path.isAbsolute(dest) || path.basename(dest) !== 'history.json' ||
        !tmp.startsWith(dest + '.') || path.dirname(tmp) !== path.dirname(dest) || !tmp.endsWith('.tmp')) return false;
    if (binding === undefined) {
        try { binding = require('./build/Release/shared_history.node'); }
        catch (error) {
            if (!['MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED'].includes(error.code)) throw error;
            binding = null;
            console.warn('[History] shared-reader publication unavailable:', error.code);
        }
    }
    return binding ? binding.publish(tmp, dest) : false;
};
