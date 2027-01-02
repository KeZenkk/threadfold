const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

test('opening the Loom skills directory returns the invoking app or null', async t => {
    const seen = [];
    const load = Module._load;
    t.mock.method(Module, '_load', function (id, ...rest) {
        if (id === 'electron') return { shell: { openPath: async dir => { seen.push(['open', dir]); return ''; } } };
        if (id === 'fs-extra') return { ensureDir: async dir => seen.push(['ensure', dir]) };
        if (['./webcore/electron-adapter', './sideBrowserService'].includes(id)) return {};
        return load.call(this, id, ...rest);
    });
    const { VCPLoomManager } = require('../modules/loom/VCPLoomManager.js');
    const rootDir = path.join('fixture', 'LoomSkills');
    for (const instance of [undefined, { appId: 'example' }]) {
        seen.length = 0;
        const result = await VCPLoomManager.prototype.openSkillManagerInCanvas.call({ appDataRoot: 'fixture' }, instance);
        assert.deepEqual(seen, [['ensure', rootDir], ['open', rootDir]]);
        assert.deepEqual(result, { success: true, appId: instance?.appId ?? null, rootDir, context: 'loom-skill' });
    }
});
