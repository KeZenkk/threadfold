const { app } = require('electron');
const assert = require('node:assert/strict');
setTimeout(() => app.exit(2), 20000).unref();
app.whenReady().then(async () => {
  const { node, electron } = process.versions;
  console.log({ node, electron });
  assert.equal(electron, '44.9.3');
  const { probe } = await import('./pi-probe.mjs');
  for (const mode of ['plain', 'allowed', 'denied', 'truncated']) console.log(await probe(mode));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
