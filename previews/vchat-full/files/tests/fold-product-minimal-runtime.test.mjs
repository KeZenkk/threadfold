import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');

test('Cut-B physical pruning removes non-core peripheral directories from disk', () => {
    const removedDirs = [
        'Musicmodules', 'VCPDistributedServer', 'ScriptoriumModules', 'docs',
        'rust_audio_engine', 'rust_projectforge_indexer', 'Gamemodules',
        'Desktopmodules', 'VCPHumanToolBox', 'DeskPetmodules', 'Dicemodules',
        'Memomodules', 'Notemodules', 'rust_assistant_engine', 'RAGmodules',
        'Canvasmodules', 'Groupmodules', 'Forummodules',
        'Chartmodules', 'Flowlockmodules', 'Voicechatmodules', 'rust_voice_input_engine',
        'modules/deskpet', 'modules/warpedFieldAtlas', 'modules/scholar',
        'modules/scriptorium', 'modules/voice', 'modules/lyrics', 'modules/game',
    ];
    for (const rel of removedDirs) {
        assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `Expected ${rel} to be physically removed`);
    }
});

test('Cut-B retains core Fold runtime, Loom, Browser and Tavern subsystems', () => {
    const retainedPaths = [
        'ProjectForgemodules/projectforge.html',
        'ProjectForgemodules/projectforge.js',
        'vendor/diff_match_patch.js',
        'modules/fold/runtime/agent.mjs',
        'modules/fold/helium-daily.cjs',
        'modules/loom/VCPLoomManager.js',
        'Loommodules/shell.html',
        'modules/ipc/browserHandlers.js',
        'modules/ipc/tavernHandlers.js',
        'modules/tavernRulesEngine.js',
        'Tavernmodules/tavern-manager.js',
        'rust_chat_data_service/Cargo.toml',
    ];
    for (const rel of retainedPaths) {
        assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `Expected ${rel} to be retained`);
    }
});

test('Single-edition tray registry keeps only active core apps without legacy dead entries or filter allowlists', () => {
    const trayCode = fs.readFileSync(path.join(ROOT, 'modules', 'trayManager.js'), 'utf8');
    assert.equal(trayCode.includes('FOLD_MINIMAL_APP_IDS'), false);
    assert.equal(trayCode.includes('isFoldMinimal'), false);
    for (const deadId of ['vchat-app-mijia', 'vchat-app-game', 'vchat-app-music', 'vchat-app-scriptorium', 'vchat-app-notes']) {
        assert.equal(trayCode.includes(deadId), false, `Expected dead app ${deadId} to be removed`);
    }
    for (const activeId of ['vchat-app-topic-library', 'vchat-app-themes', 'vchat-app-loom-manager', 'vchat-app-terminal', 'vchat-app-extensions']) {
        assert.equal(trayCode.includes(activeId), true, `Expected active app ${activeId} to be registered`);
    }

    const vm = require('node:vm');
    const sandbox = { window: {}, localStorage: { getItem: () => null, setItem: () => {} }, document: { getElementById: () => null }, console };
    vm.runInNewContext(trayCode, sandbox);
    const appIds = Array.from(sandbox.window.trayManager.getApps()).map(a => a.id).filter(id => id !== 'vchat-app-main');
    assert.deepEqual(appIds, [
        'vchat-app-topic-library',
        'vchat-app-themes',
        'vchat-app-loom-manager',
        'vchat-app-terminal',
        'vchat-app-extensions',
        'vchat-app-project-forge',
    ]);
    assert.deepEqual(Array.from(sandbox.window.trayManager.getPinnedAppIds()), [
        'vchat-app-loom-manager',
        'vchat-app-topic-library',
        'vchat-app-themes',
        'vchat-app-terminal',
        'vchat-app-extensions',
        'vchat-app-project-forge',
    ]);
});
