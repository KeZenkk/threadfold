'use strict';
// Run with the reconstructed desktop's Electron while the app is closed.
const { app, safeStorage } = require('electron');
const { resolveDataRoot } = require('./fold-desktop.cjs');
const root = resolveDataRoot(process.env);
app.setPath('userData', root);
app.whenReady().then(async () => {
  const { provisionRiver, forgetRiver } = await import('./native/river.mjs');
  const [agent, port, history, todo, ...extra] = process.argv.slice(2);
  if (extra.length || !agent || !port || (todo!==undefined&&todo!=='--todo')) throw Error();
  if (port === '--forget' && history === undefined) {
    await forgetRiver(root,agent);
    console.log('Local grant removed. Remove its digest on VCP as well.');
  } else {
    if (!/^\d+$/.test(port) || !/^[0-8]$/.test(history ?? '0')) throw Error();
    const entry = await provisionRiver(root,safeStorage,agent,Number(port),Number(history ?? 0),todo==='--todo');
    console.log('THREADFOLD_CONTEXT_GRANTS=' + JSON.stringify(entry));
  }
  app.exit(0);
}).catch(() => {
  console.error('Grant failed. Check saved agent/model, OS key storage and arguments: <agentId> <port> [0..8] [--todo] or <agentId> --forget');
  app.exit(1);
});
