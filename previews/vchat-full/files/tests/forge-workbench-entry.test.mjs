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

for (const history of [false, true]) test(`Forge inspector: ${history ? 'history HTML' : 'live DOM'} preserves full inputs and status without copy buttons`, async t => {
    const { JSDOM } = await import('jsdom');
    const { createHostedToolCallCard, renderHostedAssistantSegments } = await import('../modules/renderer/hostedToolCallRendering.js');
    const { createToolPresentation } = await import('../modules/renderer/toolPresentation.js');
    const { window } = new JSDOM('<html data-ui-mode="next"><main><div class="message-item"><div class="md-content"></div></div></main></html>');
    const doc = window.document, root = doc.querySelector('main'), content = root.querySelector('.md-content');
    const view = createToolPresentation({ root });
    t.after(() => { view.dispose(); window.close(); });
    const args = {projectId:'p',script:'echo 1\r\n'+'中文'.repeat(600)+'\n</template><img src=x>',params:{files:[{edits:[{replace:'',target:'a'}]}]}};
    const receipt = 'Bash ok\r\npath: bogus\n<script>oops()</script>\nexit 0';
    const query = {code:'const p = "threadfold-v2/";\n' + '/*长行*/'.repeat(200) + '\nreturn await q.files(p+"**");',reason:'核对 UI 入口'};
    const calls = [{id:'c1',function:{name:'forge_bash',arguments:JSON.stringify(args)},foldStatus:'failed',foldReceipt:receipt},
        {id:'c2',function:{name:'forge_query',arguments:JSON.stringify({code:'return await q.files()',reason:'   ',projectId:'p'})},foldStatus:'ok'},
        {id:'c3',function:{name:'forge_bash',arguments:JSON.stringify(args)},foldStatus:'ok',foldReceipt:null,foldInk:receipt},
        {id:'c4',function:{name:'calculator',arguments:'{}'},foldStatus:'ok',foldInkOnly:true,foldInk:'1357'},
        {id:'c5',function:{name:'forge_query',arguments:JSON.stringify({...query,ink:'mark_history'})},foldStatus:'ok',foldReceipt:'old ordinary output'},
        {id:'c6',function:{name:'forge_action',arguments:JSON.stringify({command:'ReadCode',params:{path:'secret.js'}})},foldStatus:'ok'},
        {id:'c7',function:{name:'forge_action',arguments:JSON.stringify({command:'EditCode',params:{path:'secret.js',reason:'  修复卡片\n后续说明'}})},foldStatus:'ok'}];
    if (history) content.innerHTML = renderHostedAssistantSegments([{tool_calls:calls}], x=>x, doc);
    else content.append(...createHostedToolCallCard(doc,calls).children);
    for (const toolPresentation of ['compact','inline','process','grouped']) {
        view.apply(content, {toolPresentation,toolExpansion:'attention'});
        const [first,old,saved,standalone,ordinary,legacy,edit] = content.querySelectorAll('.vcp-hosted-tool-call');
        assert.ok(saved.classList.contains('expanded'));
        assert.equal(saved.closest('[hidden]'),null);
        assert.match(saved.querySelector('.vcp-tool-summary').textContent,/Ink 已留档/);
        assert.equal(content.querySelector('.fold-forge-inspector, .vcp-tool-details details'), null);
        assert.ok(saved.querySelector('.vcp-tool-details [data-forge-part="ink"] pre'));
        assert.equal(saved.querySelector('script,img'),null);
        assert.match(standalone.textContent,/独立留档.*1357/s);
        assert.doesNotMatch(ordinary.outerHTML,/old ordinary output|已留档|未收到回执/);
        assert.doesNotMatch(first.outerHTML,/oops|已留档|失败回执/);
        const summary = ordinary.querySelector('.vcp-tool-summary');
        assert.ok(summary.querySelector('.vcp-tool-row-icon svg'));
        assert.equal(summary.querySelector('.vcp-tool-row-resource').textContent,query.reason);
        assert.equal(summary.querySelector('.vcp-tool-row-title').textContent,'V工程 · 沙箱查询');
        if (!ordinary.classList.contains('expanded')) ordinary.querySelector('.vcp-tool-row-toggle').click();
        assert.equal(ordinary.querySelector('[data-forge-part="code"], [data-forge-part="script"]'), null);
        const ordArgs = ordinary.querySelector('.vcp-tool-details [data-forge-part="args"]');
        assert.ok(ordArgs);
        const expectedOrd = `code: ${query.code.replace(/\n/g, '\n  ')}\nreason: ${query.reason}\nink: mark_history`;
        assert.equal(ordArgs.querySelector('pre').textContent, expectedOrd);
        assert.doesNotMatch(ordArgs.querySelector('pre').textContent, /\\n/);
        assert.equal(content.querySelector('.vcp-tool-copy-btn, .vcp-tool-details button'), null);
        if (!old.classList.contains('expanded')) old.querySelector('.vcp-tool-row-toggle').click();
        for (const card of [first,old,saved,legacy]) {
            const head = card.querySelector('.vcp-tool-summary');
            assert.equal(head.querySelector('.vcp-tool-row-resource, .vcp-tool-row-dot'), null);
            assert.doesNotMatch(head.textContent, /echo 1|q\.files|secret\.js/);
        }
        assert.equal(edit.querySelector('.vcp-tool-summary .vcp-tool-row-resource').textContent, '修复卡片');
        assert.equal(first.querySelector('.vcp-tool-row-title').textContent, 'V工程 · 执行命令');
        assert.match(first.querySelector('.vcp-tool-summary').textContent,/失败/);
        assert.ok(!first.hasAttribute('data-vcp-tool-pending'));
        assert.match(old.textContent,/旧记录/);
        assert.equal(first.querySelector('script,img'),null);
        const toggle = first.querySelector('.vcp-tool-row-toggle');
        toggle.click(); toggle.click();
        assert.equal(first.querySelector('[data-forge-part="script"]'), null);
        const expectedFirst = `projectId: p\nscript: ${args.script.replace(/\r\n?/g, '\n').replace(/\n/g, '\n  ')}\nparams: ${JSON.stringify(args.params, null, 2).replace(/\n/g, '\n  ')}`;
        assert.equal(first.querySelector('.vcp-tool-details [data-forge-part="args"] pre').textContent, expectedFirst);
        const savedToggle=saved.querySelector('.vcp-tool-row-toggle');
        savedToggle.click(); savedToggle.click();
        assert.equal(saved.querySelector('[data-forge-part="ink"] pre').textContent.replace(/\r\n?/g, '\n'), receipt.replace(/\r\n?/g, '\n'));
    }
});
