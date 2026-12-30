import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const allow = require('../modules/shared/embeddedAppAllowlist');
const { createForgeWorkbenchScope } = require('../modules/services/forgeWorkbenchScope');
const action = 'open-project-forge-window';
const page = 'ProjectForgemodules/projectforge.html';

test('V工程 opens as a full app and has a working standalone route, not the plan side tab', async () => {
    let launches = 0;
    const window = { VCPEmbeddedAppAllowlist: allow, chatAPI: { openForgeWorkbenchWindow: async () => { launches++; return { success: true }; } } };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'modules/trayManager.js'), 'utf8'), { window, console });
    const apps = window.trayManager.getApps().filter(a => a.name === 'V工程');
    assert.equal(apps.length, 1);
    assert.equal(apps[0].action, action);
    assert.equal(apps[0].embed, true);
    assert.match(window.trayManager.getIcon(apps[0].icon), /<svg/);
    await window.trayManager.launchApp(apps[0]);
    assert.equal(launches, 1);
    assert.equal(allow.get(action).page, page);
    assert.equal(allow.isEmbeddable('open-arbitrary-page'), false);
});

test('workbench includes plans, changes, sources, and all local dependencies', () => {
    const html = fs.readFileSync(path.join(root, page), 'utf8');
    for (const id of ['desk-recent','project-list','pane-overview','pane-timeline','pane-files','side-tab-source','side-tab-git']) assert.ok(html.includes(`id="${id}"`), id);
    for (const [, url] of html.matchAll(/<(?:link|script)\b[^>]*?\b(?:src|href)="([^"]+)"/g)) {
        if (url.startsWith('../node_modules/')) continue;
        assert.ok(fs.statSync(path.resolve(root, path.dirname(page), url)).isFile(), url);
    }
    assert.doesNotMatch(html, /Canvasmodules|VCPDistributedServer/);
});

test('workbench only: enabled host and state intersection, revocation, no chat expansion', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-scope-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = path.join(dir,'forge-state');
    fs.mkdirSync(store);
    const rows = ['ok','off','removed','different','local-disabled'].map(alias => ({ alias, id: alias, path: path.join(dir,alias), enabled: true }));
    fs.writeFileSync(path.join(store,'workspaces.json'), JSON.stringify(rows));
    const config = path.join(dir,'forge-host.json');
    fs.writeFileSync(config, JSON.stringify({enabled:true, workspaces:[rows[0], {...rows[1],enabled:false}, {...rows[3],path:dir},rows[4]]}));
    const scope = createForgeWorkbenchScope(dir, {list:()=>[{ ...rows[4], enabled:false }]});
    let read;
    scope.wrap({handle(_c, fn){ read=fn; }}).handle('git:list-workspaces', async () => {
        await Promise.resolve();
        return scope.service.list().filter(w=>w.enabled).map(w=>w.alias);
    });
    const event = rel => ({senderFrame:{url:pathToFileURL(path.join(root,rel)).href+'?vcpEmbedded=1'}});
    assert.deepEqual(await Promise.all([read(event(page)),read(event('main.html'))]), [['ok'],[]]);
    fs.writeFileSync(config, JSON.stringify({enabled:false}));
    assert.deepEqual(await read(event(page)), []);
});
