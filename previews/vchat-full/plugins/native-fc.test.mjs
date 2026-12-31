import assert from 'node:assert/strict';
import {transcript,reply} from '../files/modules/fold/test/fixtures/responses.mjs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import { createModelKeyStore } from '../files/modules/fold/native/model-keys.mjs';
import { openConfiguredFold } from '../files/modules/fold/native/deployment.mjs';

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

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const name = 'plugin_demo_reverse';
const call = { id:'call_demo_782', type:'function', function:{name:'fc', arguments:JSON.stringify({tool:name,text:'abc'})} };
test('desktop plugin: native FC round trip, card and revocation', {timeout:20000}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'fold-desktop-'));
  const requests = [];
  const { server, origin } = await listenAllowedLoopback(async (req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(204).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = transcript(req,JSON.parse(raw));
    requests.push({ auth: req.headers.authorization, url: req.url, body });
    const last = body.messages.at(-1);
    const loadCall = { id:'call_load_dn', type:'function', function:{ name:'vability', arguments:'{"action":"get","ref":"desktop-native"}' } };
    const message = last?.role === 'user' && last.content === 'Reverse abc'
      ? { role:'assistant', content:null, tool_calls:[loadCall] }
      : last?.role === 'tool' && last.tool_call_id === 'call_load_dn'
        ? { role:'assistant', content:null, tool_calls:[call] }
        : last?.role === 'user' && last.content === 'Check available tools'
          ? { role:'assistant', content:null, tool_calls:[loadCall] }
          : { role:'assistant', content:'done' };
    res.setHeader('content-type','application/json');
    res.end(reply(requests.length,message));
  });
  let host = null;
  try {
    const safeStorage = createFakeSafeStorage();
    const profileId = randomUUID();
    const serviceId = randomUUID();
    const agentId = 'AssistantAlpha';
    const topicId = 'topic_main_1';

    await mkdir(join(root, 'notes'), { recursive: true });
    const here = file => fileURLToPath(new URL(file, import.meta.url));
    const cli = (...args) => execFileSync(process.execPath,[here('./cli.mjs'),root,...args]);
    cli('install',here('./demo'));
    cli('enable','demo',agentId);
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

    host = await openConfiguredFold({
      root,
      app: { getAppPath: () => root },
      getWindow: () => ({ webContents: wc }),
      safeStorage,
    }, { VCPCHAT_APP_DATA_DIR: root });

    assert.equal(host?.desktopMode, true);
    assert.equal(host?.dailyOnly, true);
    assert.ok(host?.keyStore);

    const createdAt = Date.now();
    await host.reserveCreation(agentId, topicId, createdAt);
    agentConfig.topics.push({ id: topicId, name: '主要对话', createdAt });
    await writeFile(join(root, 'Agents', agentId, 'config.json'), `${JSON.stringify(agentConfig, null, 2)}\n`, 'utf8');
    await host.enroll(agentId, topicId);

    const topic = { ownerType: 'agent', ownerId: agentId, topicId };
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
    const rows = await sendTurn('Reverse abc');
    assert.equal(requests.length,3);
    const advertised = i => JSON.parse(requests[i].body.messages.at(-1).content).tools.includes(name);
    assert.deepEqual(requests[0].body.tools.map(t => t.function.name), ['vability','fc']);
    assert.ok(advertised(1));
    const [assistant, result] = requests[2].body.messages.slice(-2);
    assert.equal(assistant.role,'assistant');
    assert.deepEqual(assistant.tool_calls,[call]);
    assert.equal(result.role,'tool');
    assert.equal(result.tool_call_id,call.id);
    assert.equal(result.content,'cba');
    assert.equal(rows.at(-1).content,'done');
    const cards = rows.at(-1).assistantSegments.flatMap(s => s.tool_calls ?? []);
    assert.equal(cards.length,2);
    assert.equal(cards[1].function.name,name);
    assert.equal(cards[1].foldStatus,'ok');
    cli('disable','demo',agentId);
    await sendTurn('Check available tools');
    assert.equal(requests.length,6);
    for(const r of requests)assert.deepEqual(r.body.tools,requests[0].body.tools);
    assert.match(requests[5].body.messages.at(-1).content,/not found/i);
    assert.equal(advertised(4),false);
  } finally {
    if (host) await host.drain();
    await new Promise((r) => server.close(r));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
