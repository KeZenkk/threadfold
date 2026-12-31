import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

import { createHostedToolCallCard } from '../modules/renderer/hostedToolCallRendering.js';
import { createToolPresentation } from '../modules/renderer/toolPresentation.js';
import { readHostedToolFields, hostedToolName } from '../modules/chat/hostedToolFields.js';
import { collectConversationScope } from '../modules/ui-system/conversation-scope.js';
import { openConfiguredFold } from '../modules/fold/native/deployment.mjs';
import { createModelKeyStore } from '../modules/fold/native/model-keys.mjs';

test('refinement 1 & 2: forge_* and vability render human-friendly Chinese titles without double-nested single-card wrapper', t => {
    const dom = new JSDOM('<html data-ui-mode="next"><body class="vcp-ui-scope"><article class="message-item"><div class="md-content"></div></article></body></html>');
    const doc = dom.window.document;
    const root = doc.querySelector('article');
    const body = root.firstElementChild;
    const p = createToolPresentation({
        root,
        getProfile: () => ({ toolPresentation: 'grouped', toolExpansion: 'attention' }),
    });
    t.after(() => { p.dispose(); dom.window.close(); });

    // Single self-contained vability card: must NOT wrap in outer "vability · 1 请求" process box
    const singleBatch = createHostedToolCallCard(doc, [{
        id: 'c_vab_1',
        function: { name: 'vability', arguments: JSON.stringify({ action: 'load', ref: 'project' }) },
        foldStatus: 'ok',
    }]);
    body.append(...singleBatch.children);
    p.apply(body);
    assert.equal(body.querySelector('.vcp-tool-process'), null, 'single Fold card should not double-wrap');
    const rowTitle = body.querySelector('.vcp-tool-row-title')?.textContent;
    const rowState = body.querySelector('.vcp-tool-row-state')?.textContent;
    assert.equal(rowTitle, '能力手册 · 装载能力包');
    assert.equal(rowState, '已完成');
    assert.equal(body.querySelectorAll('[data-fold-status]').length, 0, 'status merged cleanly into single row state');

    // Multi-call forge_* batch: friendly Chinese titles inside grouped process
    body.replaceChildren();
    const multiBatch = createHostedToolCallCard(doc, [
        {
            id: 'c_f1',
            function: { name: 'forge_action', arguments: JSON.stringify({ command: 'CreateFile', projectId: 'pyjo0', path: 'demo.js' }) },
            foldStatus: 'ok',
        },
        {
            id: 'c_f2',
            function: { name: 'forge_eval_symbol', arguments: JSON.stringify({ projectId: 'pyjo0', path: 'demo.js#run' }) },
            foldStatus: 'ok',
        },
        {
            id: 'c_f3',
            function: { name: 'forge_create_file', arguments: JSON.stringify({ projectId: 'pyjo0', path: 'new.js', reason: 'add' }) },
            foldStatus: 'ok',
        },
        {
            id: 'c_f4',
            function: { name: 'forge_rollback', arguments: JSON.stringify({ projectId: 'pyjo0', batch: 'b12' }) },
            foldStatus: 'ok',
        },
    ]);
    body.append(...multiBatch.children);
    p.apply(body);
    const titles = [...body.querySelectorAll('.vcp-tool-row-title')].map(n => n.textContent);
    assert.deepEqual(titles, ['V工程 · 创建文件', 'V工程 · 运行符号测试', 'V工程 · 创建文件', 'V工程 · 回退变更']);
});

test('refinement 3: hostedToolFields and conversationScope recognize native forge_* calls for workbench panel', () => {
    const call = {
        id: 'call_pf_9',
        type: 'function',
        function: {
            name: 'forge_edit_code',
            arguments: JSON.stringify({ projectId: 'pyjo0', path: 'hello-forge.js', batch: 'b42' }),
        },
    };
    const fields = readHostedToolFields(call);
    assert.equal(hostedToolName(fields), 'projectforge');
    assert.equal(fields.command, 'EditCode');
    assert.equal(fields.projectId, 'pyjo0');

    const typedCall = {
        id: 'call_pf_10',
        type: 'function',
        function: {
            name: 'forge_rollback',
            arguments: JSON.stringify({ projectId: 'pyjo0', batch: 'b43' }),
        },
    };
    const typedFields = readHostedToolFields(typedCall);
    assert.equal(hostedToolName(typedFields), 'projectforge');
    assert.equal(typedFields.command, 'Rollback');
    assert.equal(typedFields.projectId, 'pyjo0');

    const scope = collectConversationScope([{
        id: 'm1',
        role: 'assistant',
        content: '已完成修改',
        assistantSegments: [{ tool_calls: [call, typedCall] }, { content: '已完成修改' }],
    }]);
    assert.deepEqual(scope.projectIds, ['pyjo0']);
    assert.equal(scope.batchIds.has(42), true);
    assert.equal(scope.batchIds.has(43), true);
});

async function listenLoopback(handler) {
    for (let i = 0; i < 16; i++) {
        const server = createServer(handler);
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        const { port } = server.address();
        try {
            await fetch(`http://127.0.0.1:${port}/__probe`, { method: 'HEAD' }).catch(err => {
                if (String(err?.cause?.message || err?.message || '').includes('bad port')) throw err;
            });
            return { server, origin: `http://127.0.0.1:${port}` };
        } catch {
            await new Promise(r => server.close(r));
        }
    }
    throw new Error('no loopback port');
}

test('refinement 4 & 5: desktop ink="mark_history" persists across turns and tools remain available beyond 48 hops until model stop', async t => {
    const root = await mkdtemp(join(tmpdir(), 'fold-refine-ink-'));
    const safeStorage = {
        isEncryptionAvailable: () => true,
        encryptString: plain => Buffer.from(`enc:${plain}`, 'utf8'),
        decryptString: buf => Buffer.from(buf).toString('utf8').slice(4),
    };
    const requests = [];
    let mode = 'ink';
    const toolSteps = 65;
    let start = 0;

    const { server, origin } = await listenLoopback(async (req, res) => {
        if (req.method === 'HEAD') { res.writeHead(204).end(); return; }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        requests.push(body);
        res.setHeader('content-type', 'application/json');

        if (mode === 'ink') {
            const last = body.messages.at(-1);
            if (last?.role === 'user' && String(last.content).includes('第一问')) {
                res.end(JSON.stringify({
                    id: `cmpl-${requests.length}`,
                    object: 'chat.completion',
                    choices: [{
                        index: 0,
                        finish_reason: 'tool_calls',
                        message: {
                            role: 'assistant',
                            content: '',
                            tool_calls: [{
                                id: 'c_load_dn',
                                type: 'function',
                                function: { name: 'vability', arguments: JSON.stringify({ action: 'load', ref: 'desktop-native' }) },
                            }],
                        },
                    }],
                }));
                return;
            }
            if (last?.role === 'tool' && last.tool_call_id === 'c_load_dn') {
                res.end(JSON.stringify({
                    id: `cmpl-${requests.length}`,
                    object: 'chat.completion',
                    choices: [{
                        index: 0,
                        finish_reason: 'tool_calls',
                        message: {
                            role: 'assistant',
                            content: '',
                            tool_calls: [{
                                id: 'c_ink_1',
                                type: 'function',
                                function: { name: 'calculator', arguments: JSON.stringify({ op: 'add', a: 400, b: 32, ink: 'mark_history' }) },
                            }],
                        },
                    }],
                }));
                return;
            }
            if (last?.role === 'tool') {
                res.end(JSON.stringify({
                    id: `cmpl-${requests.length}`,
                    object: 'chat.completion',
                    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '计算完毕：432。' } }],
                }));
                return;
            }
            // Second turn follow-up: must see threadfold_ink injected
            res.end(JSON.stringify({
                id: `cmpl-${requests.length}`,
                object: 'chat.completion',
                choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '追问收到。' } }],
            }));
            return;
        }

        // Bound the fixture itself: the desktop no longer removes tools to force a stop.
        if (requests.length - start <= toolSteps && body.tools?.length) {
            const hasTime = body.tools.some(t => t.function?.name === 'current_time');
            res.end(JSON.stringify({
                id: `cmpl-loop-${requests.length}`,
                object: 'chat.completion',
                choices: [{
                    index: 0,
                    finish_reason: 'tool_calls',
                    message: {
                        role: 'assistant',
                        content: '',
                        tool_calls: [{
                            id: `c_loop_${requests.length}`,
                            type: 'function',
                            function: hasTime
                                ? { name: 'current_time', arguments: '{}' }
                                : { name: 'vability', arguments: JSON.stringify({ action: 'load', ref: 'desktop-native' }) },
                        }],
                    },
                }],
            }));
            return;
        }
        res.end(JSON.stringify({
            id: `cmpl-final-${requests.length}`,
            object: 'chat.completion',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '模型主动结束。' } }],
        }));
    });

    let fold = null;
    t.after(async () => {
        if (fold) await fold.drain();
        await new Promise(r => server.close(r));
        await rm(root, { recursive: true, force: true });
    });

    const profileId = randomUUID();
    const serviceId = randomUUID();
    await writeFile(join(root, 'daily.json'), JSON.stringify({ version: 1, profileId, serviceId }));
    await writeFile(join(root, 'fold-runtime.json'), JSON.stringify({ version: 1, enabled: true, provider: 'desktop', routing: 'new', profileId }));
    await mkdir(join(root, 'Agents', 'Pi'), { recursive: true });
    const config = {
        id: 'Pi',
        name: 'Pi',
        model: 'test-model',
        streamOutput: false,
        topics: [],
    };
    const saveAgent = () => writeFile(join(root, 'Agents', 'Pi', 'config.json'), JSON.stringify(config));
    await saveAgent();
    const store = createModelKeyStore(root, safeStorage);
    const cleaned = await store.interceptSettingsSave({ vcpServerUrl: origin, vcpApiKey: randomUUID() }, {});
    await writeFile(join(root, 'settings.json'), JSON.stringify(cleaned));

    const wc = { mainFrame: { url: pathToFileURL(join(root, 'main.html')).href }, getURL: () => wc.mainFrame.url, isDestroyed: () => false };
    const event = { sender: wc, senderFrame: wc.mainFrame };
    fold = await openConfiguredFold({ root, app: { getAppPath: () => root }, getWindow: () => ({ webContents: wc }), safeStorage }, { VCPCHAT_APP_DATA_DIR: root });
    const createdAt = Date.now();
    await fold.reserveCreation('Pi', 'top1', createdAt);
    config.topics.push({ id: 'top1', createdAt, name: 'T1' });
    await saveAgent();
    await fold.enroll('Pi', 'top1');
    const topic = { ownerType: 'agent', ownerId: 'Pi', topicId: 'top1' };

    const submitAndWait = async content => {
        const sub = await fold.route(event, 'submit', {
            topic,
            trigger: 'reply',
            message: { id: `msg_${randomUUID()}`, role: 'user', name: '用户', timestamp: Date.now(), content, attachments: [] },
        }, () => assert.fail('legacy'));
        assert.equal(sub.success, true);
        const deadline = Date.now() + 15000;
        while (fold.active && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 10));
        }
        assert.equal(fold.active, false);
        const rows = await fold.inspectRows({ itemId: 'Pi', topicId: 'top1' });
        return rows.at(-1);
    };

    const a1 = await submitAndWait('第一问');
    assert.equal(a1.finishReason, 'completed');
    const a2 = await submitAndWait('第二问追问');
    assert.equal(a2.finishReason, 'completed');
    const followReq = requests.at(-1);
    const inkMsgs = followReq.messages.filter(m => m.name === 'threadfold_ink');
    assert.equal(inkMsgs.length, 1, 'marked receipt should persist into follow-up request via threadfold_ink');
    assert.match(inkMsgs[0].content, /432/);

    start = requests.length;
    mode = 'long-chain';
    const a3 = await submitAndWait('连续调用工具后主动结束');
    assert.equal(a3.finishReason, 'completed');
    assert.equal(a3.content, '模型主动结束。');
    assert.equal(requests.length - start, toolSteps + 1);
    for (const [i, req] of requests.slice(start + 1).entries()) {
        assert.ok(req.tools?.some(tool => tool.function?.name === 'current_time'));
        assert.equal(req.messages.at(-1).role, 'tool');
        assert.equal(req.messages.at(-1).tool_call_id, `c_loop_${start + i + 1}`);
    }
});

test('refinement 6 & 7: prompt-manager omits [文本|模块|预制] mode bar and tool status CSS enforces nowrap', async () => {
    const { readFileSync } = await import('node:fs');
    const msgCss = readFileSync('styles/messageRenderer.css', 'utf8');
    const tpCss = readFileSync('styles/ui-system/tool-presentation.css', 'utf8');
    assert.match(msgCss, /\.vcp-tool-summary\s*\{[^}]*flex-wrap:\s*nowrap/s);
    assert.match(msgCss, /\.vcp-tool-fold-status\s*\{[^}]*white-space:\s*nowrap/s);
    assert.match(tpCss, /\.vcp-tool-fold-status\s*\{[^}]*word-break:\s*keep-all/s);

    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<!doctype html><div id="pmHost"></div>', { runScripts: 'dangerously' });
    const pmSrc = readFileSync('Promptmodules/prompt-manager.js', 'utf8');
    dom.window.eval(pmSrc);
    dom.window.OriginalPromptModule = class {
        updateContext(_id, cfg) { this.cachedContent = cfg.originalSystemPrompt || ''; }
        render(el) { el.innerHTML = `<textarea class="orig-ta">${this.cachedContent}</textarea>`; }
    };
    const pm = new dom.window.PromptManager();
    await pm.init({ containerElement: dom.window.document.getElementById('pmHost'), electronAPI: { loadSettings: async () => ({}) } });
    await pm.updateAgentContext('Pi', { systemPrompt: '# Role: 溟月', promptMode: 'modular' });
    assert.equal(dom.window.document.querySelector('.prompt-mode-selector'), null, 'mode selector bar must not render');
    assert.equal(pm.getMode(), 'original');
    assert.match(dom.window.document.querySelector('.orig-ta')?.value || '', /溟月/);
});
