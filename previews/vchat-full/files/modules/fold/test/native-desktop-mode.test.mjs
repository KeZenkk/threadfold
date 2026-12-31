import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import { createModelKeyStore, SAVED_KEY_MASK } from '../native/model-keys.mjs';
import { openConfiguredFold } from '../native/deployment.mjs';

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const text = Buffer.from(buf).toString('utf8');
      assert.ok(text.startsWith('enc:'), 'expected encrypted payload');
      return text.slice(4);
    },
  };
}

async function listenAllowedLoopback(handler) {
  for (let i = 0; i < 16; i += 1) {
    const server = createServer(handler);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    try {
      await fetch(`http://127.0.0.1:${port}/__probe`, { method: 'HEAD' }).catch((err) => {
        if (String(err?.cause?.message || err?.message || '').includes('bad port')) throw err;
      });
      return { server, origin: `http://127.0.0.1:${port}` };
    } catch {
      await new Promise((r) => server.close(r));
    }
  }
  throw new Error('unable to allocate fetch-allowed loopback port');
}

test('model-keys encrypts API keys via safeStorage, keeps settings.json blank, and preserves masked saves', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fold-keys-'));
  try {
    const store = createModelKeyStore(root, createFakeSafeStorage());

    const cleaned1 = await store.interceptSettingsSave(
      {
        vcpServerUrl: 'https://api.example.test',
        vcpApiKey: 'k-alpha-99',
        vcpToolKey: 'k-brave-78',
      },
      {},
    );
    assert.equal(cleaned1.vcpApiKey, '');
    assert.equal(cleaned1.vcpToolKey, '');

    assert.equal(await store.loadForServerUrl('https://api.example.test/v1'), 'k-alpha-99');
    assert.equal(await store.loadToolKey('brave-search'), 'k-brave-78');

    const masked = await store.maskSettingsForRenderer({
      vcpServerUrl: 'https://api.example.test',
      vcpApiKey: '',
      vcpToolKey: '',
    });
    assert.equal(masked.vcpApiKey, SAVED_KEY_MASK);
    assert.equal(masked.vcpToolKey, SAVED_KEY_MASK);

    // Re-saving unchanged mask keeps the encrypted secret intact
    await store.interceptSettingsSave(
      {
        vcpServerUrl: 'https://api.example.test',
        vcpApiKey: SAVED_KEY_MASK,
        vcpToolKey: SAVED_KEY_MASK,
      },
      { vcpServerUrl: 'https://api.example.test' },
    );
    assert.equal(await store.loadForServerUrl('https://api.example.test'), 'k-alpha-99');
    assert.equal(await store.loadToolKey('brave-search'), 'k-brave-78');

    // Clearing field forgets the key
    await store.interceptSettingsSave(
      { vcpServerUrl: 'https://api.example.test', vcpApiKey: '', vcpToolKey: '' },
      { vcpServerUrl: 'https://api.example.test' },
    );
    assert.equal(await store.loadForServerUrl('https://api.example.test'), null);
    assert.equal(await store.loadToolKey('brave-search'), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('desktop provider runs settings-configured model without 12-turn cap and executes native note & memory tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fold-desktop-'));
  const requests = [];
  const { server, origin } = await listenAllowedLoopback(async (req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(204).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ auth: req.headers.authorization, url: req.url, body });

    const last = body.messages.at(-1);
    res.setHeader('content-type', 'application/json');
    if (last?.role === 'user' && String(last.content).includes('查笔记')) {
      assert.deepEqual(body.tools.map((t) => t.function.name), ['vability']);
      res.end(JSON.stringify({
        id: `cmpl-${requests.length}`,
        object: 'chat.completion',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '先装载桌面日常工具包…',
            tool_calls: [{
              id: 'call_vab_1',
              type: 'function',
              function: { name: 'vability', arguments: JSON.stringify({ action: 'load', ref: 'desktop-native' }) },
            }],
          },
        }],
      }));
      return;
    }
    if (last?.role === 'tool' && last.tool_call_id === 'call_vab_1') {
      const loadPayload = JSON.parse(last.content);
      assert.equal(loadPayload.loaded, true);
      assert.match(loadPayload.manual, /read_note/);
      res.end(JSON.stringify({
        id: `cmpl-${requests.length}`,
        object: 'chat.completion',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '正在查阅本地笔记本与计算器…',
            tool_calls: [
              {
                id: 'call_note_1',
                type: 'function',
                function: { name: 'read_note', arguments: JSON.stringify({ name: '航行手册.md' }) },
              },
              {
                id: 'call_mem_1',
                type: 'function',
                function: { name: 'memory_search', arguments: JSON.stringify({ query: '灯塔频率' }) },
              },
              {
                id: 'call_calc_1',
                type: 'function',
                function: { name: 'calculator', arguments: JSON.stringify({ op: 'multiply', a: 19, b: 3, ink: 'mark_history' }) },
              },
            ],
          },
        }],
      }));
      return;
    }
    if (last?.role === 'tool') {
      const toolTexts = body.messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n');
      assert.ok(toolTexts.includes('东海七号灯塔频率为 432Hz'));
      assert.ok(toolTexts.includes('57'));
      res.end(JSON.stringify({
        id: `cmpl-${requests.length}`,
        object: 'chat.completion',
        choices: [{
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: '已查明笔记本：东海七号灯塔频率为 432Hz，19×3=57。',
          },
        }],
      }));
      return;
    }
    res.end(JSON.stringify({
      id: `cmpl-${requests.length}`,
      object: 'chat.completion',
      choices: [{
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content: `收到第 ${requests.length} 次对话` },
      }],
    }));
  });

  let host = null;
  try {
    const safeStorage = createFakeSafeStorage();
    const profileId = randomUUID();
    const serviceId = randomUUID();
    const agentId = 'AssistantAlpha';
    const topicId = 'topic_main_1';

    await mkdir(join(root, 'notes'), { recursive: true });
    await writeFile(join(root, 'notes', '航行手册.md'), '# 航行手册\n东海七号灯塔频率为 432Hz，切记保持航向。\n', 'utf8');
    await writeFile(join(root, 'daily.json'), `${JSON.stringify({ version: 1, profileId, serviceId }, null, 2)}\n`, 'utf8');
    await writeFile(join(root, 'fold-runtime.json'), `${JSON.stringify({
      version: 1,
      enabled: true,
      profileId,
      provider: 'desktop',
      routing: 'new',
    }, null, 2)}\n`, 'utf8');

    const keyStore = createModelKeyStore(root, safeStorage);
    await keyStore.interceptSettingsSave({
      vcpServerUrl: origin,
      vcpApiKey: 'k-desk-99',
    }, {});

    await writeFile(join(root, 'settings.json'), `${JSON.stringify({
      userName: '用户',
      vcpServerUrl: origin,
      vcpApiKey: '',
      networkNotesPaths: [join(root, 'notes')],
      enableVcpToolInjection: false,
    }, null, 2)}\n`, 'utf8');

    const agentConfig = {
      id: agentId,
      name: 'Alpha',
      systemPrompts: '你是桌面助手 Alpha。',
      model: 'custom/pi-sonnet-4',
      temperature: 0.5,
      maxOutputTokens: 4096,
      contextTokenLimit: 32000,
      streamOutput: false,
      topics: [],
    };
    await mkdir(join(root, 'Agents', agentId), { recursive: true });
    await writeFile(join(root, 'Agents', agentId, 'config.json'), `${JSON.stringify(agentConfig, null, 2)}\n`, 'utf8');

    const wc = {
      mainFrame: { url: pathToFileURL(join(root, 'main.html')).href },
      getURL: () => wc.mainFrame.url,
      isDestroyed: () => false,
    };
    const event = { sender: wc, senderFrame: wc.mainFrame };

    const open = () => openConfiguredFold({
      root,
      app: { getAppPath: () => root },
      getWindow: () => ({ webContents: wc }),
      safeStorage,
    }, { VCPCHAT_APP_DATA_DIR: root });

    host = await open();
    assert.equal(host?.desktopMode, true);
    assert.equal(host?.dailyOnly, true);
    assert.ok(host?.keyStore);

    const createdAt = Date.now();
    await host.reserveCreation(agentId, topicId, createdAt);
    agentConfig.topics.push({ id: topicId, name: '主要对话', createdAt });
    await writeFile(join(root, 'Agents', agentId, 'config.json'), `${JSON.stringify(agentConfig, null, 2)}\n`, 'utf8');
    await host.enroll(agentId, topicId);

    // Ensure settings.json has zero plaintext secret
    const rawSettings = await readFile(join(root, 'settings.json'), 'utf8');
    assert.ok(!rawSettings.includes('synth-desktop-token-999'));

    const topic = { ownerType: 'agent', ownerId: agentId, topicId };
    const submitAndWait = async (tCtx, content) => {
      const res = await host.route(
        event,
        'submit',
        {
          topic,
          trigger: 'reply',
          message: {
            role: 'user',
            name: '用户',
            id: `msg_${randomUUID()}`,
            timestamp: Date.now(),
            attachments: [],
            content,
          },
        },
        () => assert.fail('unexpected legacy fallback'),
      );
      assert.equal(res.success, true);
      await tCtx.waitFor(() => assert.ok(!host.active), { interval: 10, timeout: 5000 });
      return host.inspectRows({ itemId: agentId, topicId });
    };

    // Wait helper via polling
    const waitIdle = async () => {
      const deadline = Date.now() + 5000;
      while (host.active && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(!host.active, 'expected host run to settle');
    };
    const sendTurn = async (content) => {
      const res = await host.route(
        event,
        'submit',
        {
          topic,
          trigger: 'reply',
          message: {
            role: 'user',
            name: '用户',
            id: `msg_${randomUUID()}`,
            timestamp: Date.now(),
            attachments: [],
            content,
          },
        },
        () => assert.fail('unexpected legacy fallback'),
      );
      assert.equal(res.success, true);
      await waitIdle();
      return host.inspectRows({ itemId: agentId, topicId });
    };
    void submitAndWait;

    const rows1 = await sendTurn('请帮我查笔记里的灯塔频率并计算 19*3');
    assert.match(rows1.at(-1).content, /432Hz/);
    const segs = rows1.at(-1).assistantSegments || [];
    const toolCalls = segs.flatMap((s) => s.tool_calls || []);
    assert.equal(toolCalls.length, 4);
    assert.deepEqual(toolCalls.map((c) => c.function?.name), ['vability', 'read_note', 'memory_search', 'calculator']);
    assert.equal(toolCalls[3].foldValue, 57);
    assert.ok(toolCalls.every(c=>c.foldInk===undefined), 'no Ink in committed index');
    const readInk = async () => (await host.readRows({itemType:'agent',itemId:agentId,topicId}))[1].assistantSegments
      .flatMap(s=>s.tool_calls??[]).filter(c=>c.foldInk!==undefined).map(c=>[c.id,c.foldInk]);
    const shown = await readInk();
    assert.equal(shown.length,1);
    assert.equal(shown[0][0],'call_calc_1');
    assert.match(shown[0][1],/57/);

    // Verify NO 12-request cap exists in formal desktop mode (run 16 total requests!)
    for (let turn = 0; turn < 13; turn += 1) {
      await sendTurn(`连续对话第 ${turn + 2} 轮`);
    }
    await host.drain();
    host = await open();
    assert.deepEqual(await readInk(),shown);
    assert.equal(requests.length, 16);
    assert.ok(requests.every((r) => r.auth === 'Bearer k-desk-99'));
  } finally {
    if (host) await host.drain();
    await new Promise((r) => server.close(r));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('desktop web_fetch blocks private SSRF addresses and extracts clean HTML text, and web_search parses results', async () => {
  const { Readable } = await import('node:stream');
  const { createUrlFetchReader, createWebSearchReader } = await import('../native/desktop-tools.mjs');

  // 1. Private IP SSRF blocked before network fetch
  let networkCalled = false;
  const ssrfReader = createUrlFetchReader({
    resolveDns: async () => [['10', '0', '0', '1'].join('.')],
    request: async () => {
      networkCalled = true;
      throw new Error('must not reach network');
    },
  });
  const blockedText = await ssrfReader.read({ url: 'https://internal.example.test/secret' }, new AbortController().signal);
  assert.equal(networkCalled, false);
  assert.match(blockedText, /blocked.*unicast/i);

  // 2. Public HTTPS HTML extracted cleanly without script/style noise
  const htmlReader = createUrlFetchReader({
    resolveDns: async () => ['93.184.216.34'],
    request: async () => {
      const stream = Readable.from([
        Buffer.from('<!doctype html><html><head><title>航标公报</title><style>.x{color:red}</style></head><body><script>alert(1)</script><h1>东海航标</h1><p>今日浪高 1.2 米，能见度良好。</p></body></html>', 'utf8'),
      ]);
      stream.statusCode = 200;
      stream.headers = { 'content-type': 'text/html; charset=utf-8' };
      return stream;
    },
  });
  const pageText = await htmlReader.read({ url: 'https://example.com/bulletin' }, new AbortController().signal);
  assert.match(pageText, /东海航标/);
  assert.match(pageText, /今日浪高 1\.2 米/);
  assert.ok(!pageText.includes('alert(1)'));

  // 3. Brave Search reader formats structured search results
  const searchReader = createWebSearchReader({
    key: 'synth-brave-key',
    request: async () => new Response(
      JSON.stringify({
        web: {
          results: [
            { title: 'Threadfold Guide', url: 'https://example.com/tf', description: 'Minimal Pi desktop runtime.' },
          ],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  });
  const searchText = await searchReader.read({ query: 'Threadfold' }, new AbortController().signal);
  assert.match(searchText, /Threadfold Guide/);
  assert.match(searchText, /https:\/\/example\.com\/tf/);
});
