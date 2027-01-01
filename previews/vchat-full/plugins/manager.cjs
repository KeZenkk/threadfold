'use strict';
const path = require('node:path');
const center = require('../../../extension-center/manager.cjs');
module.exports = center;

if (require.main === module) {
  const { app } = require('electron');
  const [root, agent, host] = process.argv.slice(2);
  if (!root || !path.isAbsolute(root) || !agent) throw Error('electron manager.cjs ABSOLUTE_PROFILE_ROOT AGENT_ID');
  app.on('window-all-closed', () => app.quit());
  center.openManager({ root, agentId: agent, host }).catch((err) => { console.error(err); app.exit(1); });
}