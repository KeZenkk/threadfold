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
        'ProjectForgemodules', 'Canvasmodules', 'Groupmodules', 'Forummodules',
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

test('Fold minimal tray allowlist retains Loom while stripping entertainment/peripheral apps', () => {
    const trayCode = fs.readFileSync(path.join(ROOT, 'modules', 'trayManager.js'), 'utf8');
    assert.match(trayCode, /FOLD_MINIMAL_APP_IDS/);
    assert.match(trayCode, /'vchat-app-loom-manager'/);
    assert.equal(trayCode.includes("'game'"), true);
});
