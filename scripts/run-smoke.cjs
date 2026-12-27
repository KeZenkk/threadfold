'use strict';
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

// Keep Chromium's profile separate from both the default profile and chat fixtures.
// Only remove it after Electron exits and releases its Windows cache locks.
module.exports = function runSmoke(script) {
  const profile = mkdtempSync(join(tmpdir(), 'threadfold-smoke-profile-'));
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('electron'), [script, `--user-data-dir=${profile}`],
      { env, stdio: 'inherit', timeout: 90000 });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
};
