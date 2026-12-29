import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');

test('appFeatures forceDisabled strips DeskPet and WarpedFieldAtlas without mutating disk', () => {
    const { createAppFeatures } = require(path.join(PROJECT_ROOT, 'modules', 'appFeatures.js'));
    const tempAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'fold-app-features-'));
    try {
        const baseline = createAppFeatures({ projectRoot: PROJECT_ROOT, appDataRoot: tempAppData });
        const baselineMap = new Map(baseline.list().map(item => [item.name, item.enabled]));
        assert.equal(baselineMap.get('DeskPet'), true);
        assert.equal(baselineMap.get('WarpedFieldAtlas'), true);

        const minimal = createAppFeatures({
            projectRoot: PROJECT_ROOT,
            appDataRoot: tempAppData,
            forceDisabled: ['DeskPet', 'WarpedFieldAtlas'],
        });
        const minimalMap = new Map(minimal.list().map(item => [item.name, item.enabled]));
        assert.equal(minimalMap.get('DeskPet'), false);
        assert.equal(minimalMap.get('WarpedFieldAtlas'), false);
        assert.equal(minimal.inactiveFolders().includes('deskpet'), true);
        assert.equal(minimal.inactiveFolders().includes('warpedFieldAtlas'), true);
        assert.equal(minimal.rendererEntries().length, 0);
        assert.equal(fs.existsSync(path.join(tempAppData, 'features.json')), false);
    } finally {
        fs.rmSync(tempAppData, { recursive: true, force: true });
    }
});

test('agentHandlers does not eagerly load agentMood when mood subsystem is inactive', () => {
    const moodPath = require.resolve(path.join(PROJECT_ROOT, 'modules', 'agentMood.js'));
    const handlerPath = require.resolve(path.join(PROJECT_ROOT, 'modules', 'ipc', 'agentHandlers.js'));
    delete require.cache[moodPath];
    delete require.cache[handlerPath];
    require(handlerPath);
    assert.equal(Boolean(require.cache[moodPath]), false);
});

test('Fold minimal tray allowlist retains Loom while stripping entertainment/peripheral apps', () => {
    const trayCode = fs.readFileSync(path.join(PROJECT_ROOT, 'modules', 'trayManager.js'), 'utf8');
    assert.match(trayCode, /'vchat-app-loom-manager'/);
    assert.doesNotMatch(trayCode, /FOLD_MINIMAL_APP_IDS[\s\S]*?'vchat-app-game'/);
    assert.doesNotMatch(trayCode, /FOLD_MINIMAL_APP_IDS[\s\S]*?'vchat-app-music'/);
    assert.doesNotMatch(trayCode, /FOLD_MINIMAL_APP_IDS[\s\S]*?'vchat-app-scriptorium'/);
    assert.doesNotMatch(trayCode, /FOLD_MINIMAL_APP_IDS[\s\S]*?'vchat-app-scholar'/);

    const mainCode = fs.readFileSync(path.join(PROJECT_ROOT, 'main.js'), 'utf8');
    assert.match(mainCode, /const loomManagerModule = require\('\.\/modules\/loom\/VCPLoomManager'\);/);
    assert.match(mainCode, /const tavernHandlers = require\('\.\/modules\/ipc\/tavernHandlers'\);/);
    assert.match(mainCode, /forceDisabled: isFoldProductLaunch \? \['DeskPet', 'WarpedFieldAtlas'\] : \[\]/);
});
