import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createSidePaneLauncher } from '../modules/ui-system/side-pane/side-pane-launcher.js';
import { createSidePaneLauncherWiring } from '../modules/renderer/sidePaneLauncherWiring.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('sidePaneWiring physically drops fake side-chat entry and selection chat bubble', () => {
    const wiringSrc = fs.readFileSync(path.join(ROOT, 'modules/renderer/sidePaneWiring.js'), 'utf8');
    assert.ok(!wiringSrc.includes('defineSideChatTabType'), 'fake side-chat tab must not be registered');
    assert.ok(!wiringSrc.includes('initSelectionChatButton'), 'selection side-chat floating trigger must not be mounted');
    assert.ok(wiringSrc.includes('defineBrowserTabType'), 'browser companion tab must remain active');
    assert.ok(wiringSrc.includes('defineTerminalTabType'), 'terminal companion tab must remain active');
    assert.ok(wiringSrc.includes('defineModelTrajectoryTabType'), 'trajectory companion tab must remain active');
    assert.ok(wiringSrc.includes('definePlanDetailTabType'), 'plan-detail companion tab must remain active');
});

test('tools and apps have separate pages; terminal is unique and V工程 opens inline or separately', () => {
    const dom = new JSDOM(fs.readFileSync(path.join(ROOT,'main.html'),'utf8'));
    const doc = dom.window.document;
    doc.documentElement.dataset.vcpFoldMinimal = 'true';
    const list = doc.querySelector('.side-pane-open-tab-list');
    const entries = createSidePaneLauncher({contentContainer:doc, isNotificationsActive:()=>false, showLauncher(){},showNotifications(){}});
    for (const item of [
        { id: 'browser', label: '浏览器', icon: 'language', subtitle: '伴随查阅网页与本地预览', badge: '侧栏', order: 20 },
        { id: 'terminal', label: '终端', icon: 'terminal', subtitle: '本机 PowerShell 交互终端', badge: '侧栏', order: 30 },
        { id: 'trajectory', label: '调用轨迹', icon: 'timeline', subtitle: '实时检视模型请求与上下文开销', badge: '侧栏', order: 40 },
        { id: 'plan', label: 'V工程计划', icon: 'checklist', subtitle: '轻量跟进当前话题施工进度', badge: '侧栏', order: 45 },
    ]) {
        entries.registerEntry({ ...item, open: () => {} });
    }

    const openedTabs = [];
    const openedWindows = [];
    const controller = {
        registerOpenTabEntry: (e) => entries.registerEntry(e),
        setLauncherProfileProvider: () => {},
        setLauncherAppsProvider: provider => entries.setAppsProvider(provider),
        setLauncherRecommendedProvider: () => { throw new Error('legacy duplicate recommended grid should not be wired'); },
    };
    const win = {
        addEventListener: () => {},
        removeEventListener: () => {},
        VCPNextShellController: { openEmbeddedApp: (app) => openedTabs.push(app.id) },
        trayManager: {
            getApps: () => [
                { id: 'vchat-app-main', name: '主窗口' },
                { id: 'vchat-app-terminal', name: '终端', action: 'open-powershell-executor-terminal' },
                { id: 'vchat-app-project-forge', name: 'V工程', embed: { kind: 'iframe' } },
                { id: 'vchat-app-topic-library', name: '话题库', action: 'open-topic-library' },
                { id: 'vchat-app-extensions', name: '扩展中心', action: 'open-extension-center' },
                { id: 'vchat-app-themes', name: '主题', embed: { kind: 'iframe' } },
                { id: 'vchat-app-loom-manager', name: 'Loom', action: 'open-loom-manager' },
            ],
            launchApp: (app) => openedWindows.push({ id: app.id, embed: app.embed }),
        },
    };

    const wiring = createSidePaneLauncherWiring({
        doc,
        win,
        chatAPI: {},
        chatManager: {},
        uiHelper: {},
        selectedItemRef: { get: () => null },
        controller,
    });

    const buttons = [...list.querySelectorAll('.side-pane-open-tab-button')];
    const labels = buttons.map(b => b.querySelector('.side-pane-open-tab-button-label')?.textContent);
    assert.deepEqual(labels, ['浏览器','终端','调用轨迹','V工程计划']);
    assert.equal(list.querySelectorAll('.side-pane-open-tab-button-sub').length,4);
    assert.equal(list.querySelectorAll('.side-pane-open-tab-button-badge').length,0);
    const tabs=[...doc.querySelectorAll('[data-launcher-tab]:not([hidden])')];
    assert.deepEqual(tabs.map(b=>b.dataset.launcherTab),['tools','apps']);
    tabs[1].click();
    assert.equal(doc.querySelector('[data-launcher-section=tools]').hidden,true);
    assert.equal(doc.querySelector('[data-launcher-section=apps]').hidden,false);
    assert.deepEqual([...doc.querySelectorAll('[data-launcher-app]')].map(b=>b.textContent.trim()),['V工程','话题库','扩展中心','主题','Loom']);
    const forgeBtn=doc.querySelector('[data-launcher-app="vchat-app-project-forge"]');
    forgeBtn.click();
    assert.deepEqual(openedTabs,['vchat-app-project-forge']);
    forgeBtn.dispatchEvent(new dom.window.MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
    tabs[0].click();
    assert.equal(doc.querySelector('[data-launcher-section=apps]').hidden,true);
    entries.dispose();
    assert.equal(openedWindows.length, 1);
    assert.equal(openedWindows[0].id, 'vchat-app-project-forge');
    assert.equal(openedWindows[0].embed, null);

    wiring.dispose();
});

test('Pi workbench has no landscape control or canvas, retains diagnostics, status pill and centered layout', () => {
    const html = fs.readFileSync(path.join(ROOT, 'ProjectForgemodules/projectforge.html'), 'utf8');

    const css = fs.readFileSync(path.join(ROOT, 'ProjectForgemodules/projectforge-scroll.css'), 'utf8');

    assert.ok(html.includes('background:#131920'), 'inline dark preload background prevents white flash');
    assert.doesNotMatch(html, /pr-scenery|sea-(?:home-)?land|projectforge-vista|显示山水封面|data-sea="type"/);
    assert.match(html, /工程资料与体检/);
    assert.match(html, /id="sea-project-info"/);
    assert.ok(css.includes('padding: 3px 11px 3px 9px;') && css.includes('border-radius: 999px;'), 'status pill wraps text cleanly');
    assert.match(css, /#project-view\s*\{[^}]*max-width:[^}]*margin-inline:\s*auto/);
    assert.match(css, /#project-header\s*\{[^}]*border-radius:\s*0;/);
});
