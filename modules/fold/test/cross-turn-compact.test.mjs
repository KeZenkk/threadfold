import {transcript,reply} from './fixtures/responses.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { openConfiguredFold } from '../native/deployment.mjs';
import { createModelKeyStore } from '../native/model-keys.mjs';
import { mountComposerContextPressure } from '../../renderer/composerContextPressure.js';
import { createChatCoreClient } from '../../renderer/chatCoreClient.js';
import { createChatCoreHost } from '../../services/chatCoreHost.js';

const safe = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: b => b.toString() };
const agent = 'A_CT', model = 'synthetic-ct', topicId = 'topic_crossturn';

async function setupCrossTurn(t, { contextTokenLimit = 4096, answer, compactAnswer } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'fold-ct-'));
  const chatRequests = [];
  const compactRequests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = transcript(req,JSON.parse(raw));
    res.setHeader('content-type', 'application/json');
    const sys = body.messages?.[0]?.content ?? '';
    const isCompact = typeof sys === 'string' && sys.includes('无损上下文状态压缩引擎');
    if (isCompact) {
      compactRequests.push(body);
      const text = compactAnswer ? compactAnswer(compactRequests.length, body) : `目标：保持跨轮连续性。\n已确认：第${compactRequests.length}次压缩快照。`;
      res.end(reply('cp-'+compactRequests.length,{content:text}));
      return;
    }
    chatRequests.push(body);
    const message = answer ? answer(chatRequests.length, body) : { role: 'assistant', content: `回复#${chatRequests.length}` };
    res.end(reply(chatRequests.length,message));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await host?.drain();
    await new Promise(r => server.close(r));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const json = (path, obj) => writeFile(join(root, path), JSON.stringify(obj));
  const profileId = randomUUID();
  await mkdir(join(root, 'Agents', agent), { recursive: true });
  await json('daily.json', { version: 1, profileId, serviceId: randomUUID() });
  await json('fold-runtime.json', { version: 1, enabled: true, provider: 'desktop', routing: 'new', profileId });
  const config = { id: agent, name: '测试角色', systemPrompt: '你是测试助手。', model, contextTokenLimit, streamOutput: false, topics: [] };
  const save = () => json(`Agents/${agent}/config.json`, config);
  await save();
  await json('settings.json', { vcpServerUrl: origin, vcpApiKey: '' });
  await createModelKeyStore(root, safe).saveForServerUrl(origin, 'model-key-ct');
  const wc = { mainFrame: { url: pathToFileURL(join(root, 'main.html')).href }, getURL: () => wc.mainFrame.url, isDestroyed: () => false };
  let host;
  async function open() {
    host = await openConfiguredFold({ root, app: { getAppPath: () => root }, getWindow: () => ({ webContents: wc }), safeStorage: safe }, { VCPCHAT_APP_DATA_DIR: root });
  }
  await open();
  const createdAt = Date.now();
  await host.reserveCreation(agent, topicId, createdAt);
  config.topics.push({ id: topicId, createdAt, name: 'crossturn' });
  await save();
  await host.enroll(agent, topicId);

  const event = { sender: wc, senderFrame: wc.mainFrame };
  const topic = { ownerType: 'agent', ownerId: agent, topicId };
  async function send(content) {
    const result = await host.route(event, 'submit', {
      topic, trigger: 'reply',
      message: { id: `msg_${randomUUID()}`, role: 'user', name: '用户', timestamp: Date.now(), attachments: [], content },
    }, () => assert.fail('legacy'));
    assert.equal(result.success, true);
    const end = Date.now() + 10000;
    while (host.active && Date.now() < end) await new Promise(r => setTimeout(r, 10));
    assert.ok(!host.active);
    return host.inspectRows({ itemId: agent, topicId });
  }
  async function findHistory(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        const hit = await findHistory(p);
        if (hit) return hit;
      } else if (e.name === 'history.json' && /[/\\]topic-[0-9a-f-]{36}-[0-9a-f-]{36}$/.test(dir)) {
        return p;
      }
    }
    return null;
  }
  async function readHistoryFile() {
    const file = await findHistory(root);
    assert.ok(file, 'expected topic history.json under ' + root);
    return JSON.parse(await readFile(file, 'utf8'));
  }
  const scope = { itemType: 'agent', itemId: agent, topicId };
  return {
    root, chatRequests, compactRequests, send, event, topic, scope, readHistoryFile,
    host: () => host,
    readRows: () => host.readRows(scope),
    replaceRows: (expected, next) => host.replaceRows(expected, next, scope),
    reopen: async () => { if (host) assert.ok(await host.drain()); await open(); },
  };
}

test('Fold reader navigates real message IDs without a legacy topic directory',async t=>{
  const fx=await setupCrossTurn(t);
  const rows=await fx.send('reader test');
  const {HistoryMutationQueue}=await import('../../services/historyMutationQueue.js');
  const reader=await import('../../services/textViewerSession.js');
  const queue=new HistoryMutationQueue({foldHost:fx.host(),userDataDir:fx.root});
  const result=await reader.readHistorySafely({queue,scope:reader.createReaderScope(fx.scope),userDataDir:fx.root});
  assert.deepEqual(result.history,rows);
  const index=await reader.getFloorIndex(result.history);
  assert.equal(index.byMessageId.get(rows[1].id),1);
});

test('Fold menu edits only final text, uses the displayed floor and explains missing question',async t=>{
  const {createMessageContextMenu}=await import('../../renderer/messageContextMenu.js');
  const {window}=new JSDOM('<main><article class="message-item" data-message-id="a"><div class="md-content">final</div></article></main>');
  t.after(()=>window.close());
  const doc=window.document, node=doc.querySelector('article');
  const segments=[{content:'progress'},{tool_calls:[{id:'one',foldStatus:'ok'}]},{content:'final'}];
  let rows=[{id:'a',role:'assistant',content:'final',assistantSegments:segments}];
  let shown=structuredClone(rows),floor,notice,warning,allow=false;const submitted=[];
  window.openSideChatWithSelection=()=>assert.fail('old side chat');
  window.chatCoreClient={foldPressure:()=>({through:id=>{floor=id;return {success:true}}})};
  const menu=createMessageContextMenu();
  menu.initializeContextMenu({chatMessagesDiv:node.parentNode,currentChatHistoryRef:{get:()=>shown,set:v=>shown=v},
    currentTopicIdRef:{get:()=>topicId},currentSelectedItemRef:{get:()=>({id:agent,type:'agent'})},globalSettingsRef:{get:()=>({})},
    uiHelper:{showToastNotification:text=>notice=text,showConfirmDialog:async text=>{warning=text;return allow;}},
    electronAPI:{chatCoreCommand:async(_,args)=>{submitted.push(args.removeFrom);return {success:false,code:'QUESTION_REMOVED'};}},
    historyMutationAuthority:{mutate:async(_,fn)=>({history:rows=fn(rows)})}},
    {compactContext:()=>assert.fail('legacy'),renderMessage:()=>{},updateMessageContent:()=>{}});
  function button(text){
    menu.showContextMenu({clientX:20,clientY:10,target:node},node,shown[0]);
    assert.doesNotMatch(doc.querySelector('#chatContextMenu').textContent,/侧栏提问/);
    return [...doc.querySelectorAll('.context-menu-item')].find(el=>el.textContent.includes(text));
  }
  await button('压缩前文').onclick();assert.equal(floor,'a');
  button('编辑消息').click();node.querySelector('textarea').value='new answer';
  await node.querySelector('.message-edit-controls button').onclick();
  assert.deepEqual(rows[0].assistantSegments,[...segments.slice(0,2),{content:'new answer'}]);
  await menu.handleRegenerateResponse(shown[0]);assert.match(notice,/原提问已删除/);
  // The latest turn is directly repeatable, even with tool calls. No tail can be truncated.
  assert.equal(warning,undefined);
  for(const finishReason of ['failed','cancelled']){
    shown[0].finishReason=finishReason;
    assert.ok(button('重新回复'));
    const before=submitted.length;
    await menu.handleRegenerateResponse(shown[0]);
    assert.equal(warning,undefined,`unexpected confirmation for latest ${finishReason} reply`);
    assert.deepEqual(submitted.slice(before),['a']);
  }
  // A later turn exists: declining must leave the history untouched.
  const prior=submitted.slice();
  shown.push({id:'later',role:'user',content:'后来'});
  for(const finishReason of ['failed','cancelled','completed']){
    shown[0].finishReason=finishReason;warning='';
    await menu.handleRegenerateResponse(shown[0]);
    assert.match(warning,/成功响应头后即替换本条回复并清除后续 1 条/);
    if(finishReason!=='completed')assert.match(warning,/工具可能再次执行.*不恢复旧记录/);
    assert.deepEqual(submitted,prior);
  }
  shown[0].finishReason='cancelled';allow=true;
  await menu.handleRegenerateResponse(shown[0]);assert.deepEqual(submitted,[...prior,'a']);
  assert(!node.classList.contains('regenerate-hidden'));menu.dispose();
});

for (const removed of [2,3]) test('compact after one-sided delete preserves independent row and uses checkpoint in next prompt '+removed, async t=>{
  const fx=await setupCrossTurn(t,{contextTokenLimit:16384,answer:n=>({role:'assistant',content:`reply-${n}:`+'答'.repeat(140)})});
  for(const n of [1,2,3])await fx.send(`ask-${n}:`+'问'.repeat(140));
  const rows=await fx.readRows();
  await fx.replaceRows(rows,rows.filter((_,i)=>i!==removed));
  const {pilot:cursor}=await fx.host().view(fx.event,undefined,0,fx.topic);
  const result=await fx.host().route(fx.event,'fold-compact',{topic:fx.topic,cursor,throughMessageId:rows[5].id},()=>assert.fail('legacy'));
  assert.deepEqual(result,{success:true});
  await fx.reopen();
  await fx.send('continue');
  const text=JSON.stringify(fx.chatRequests.at(-1).messages);
  assert.ok(!text.includes(rows[removed].content));
  const single=text.indexOf(rows[removed===2?3:2].content);
  assert.ok(single>=0);
  const marker=text.indexOf('第1次压缩快照');
  assert.ok(marker>=0,'saved summary must actually reach next request');
  assert.ok(single < marker && text.indexOf('ask-1:') < single);
  assert.ok(!text.includes('ask-3:'));
});

for (const floor of [1,2]) test('Fold menu compact through row '+floor+' does not include following answer', async t=>{
  const fx=await setupCrossTurn(t,{answer:n=>({role:'assistant',content:'answer-'+n+'原文'.repeat(80)})});
  await fx.send('first-floor'+'原文'.repeat(60));
  await fx.send('second-floor'+'原文'.repeat(60));
  const rows=await fx.readRows();
  const {pilot:cursor}=await fx.host().view(fx.event,undefined,0,fx.topic);
  const invoke=id=>fx.host().route(fx.event,'fold-compact',{topic:fx.topic,cursor,throughMessageId:id},()=>assert.fail('legacy'));
  assert.equal((await invoke(rows[0].id)).code,'NOT_NEEDED');
  assert.equal((await invoke('missing')).code,'STALE_VIEW');
  assert.deepEqual(await invoke(rows[floor].id),{success:true});
  assert.equal(fx.compactRequests.length,1);
  assert.doesNotMatch(JSON.stringify(fx.compactRequests[0]),/second-floor/);
  await fx.reopen();
  assert.deepEqual((await fx.readHistoryFile()).checkpoints[0].coveredRuns,[rows[1].id]);
});

test('cross-turn compaction end-to-end: idle pressure UI -> C1 -> archive_recall without .gz -> C2 -> reopen -> edit invalidates checkpoint', async t => {
  const html = await readFile(new URL('../../../main.html', import.meta.url), 'utf8');
  const mark = html.match(/<button id="contextPressureBtn"[\s\S]*?<\/button>/)?.[0];
  assert.ok(mark, 'main.html must contain #contextPressureBtn');
  const dom = new JSDOM(`<html data-vcp-fold-minimal="true"><body>${mark}</body></html>`);
  const doc = dom.window.document;
  const button = doc.querySelector('button');
  const noop = () => {};
  const scope = { itemType: 'agent', itemId: agent, topicId };
  const commands = [], errors = [];
  const handlers = new Map();

  let recalledSourceId = null;
  let recalledOriginalText = null;
  let cpBlockId = null;

  const fx = await setupCrossTurn(t, {
    contextTokenLimit: 4096,
    answer(n, body) {
      const call = (name, args) => ({ role: 'assistant', content: '', tool_calls: [{ id: `c_${n}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
      // Turn 5 uses archive_recall to read cp:<id> and then drill into b:<run1>:u
      if (n === 5) {
        const cpMsg = body.messages.find(m => typeof m.content === 'string' && m.content.includes('<context_checkpoint id="cp:'));
        cpBlockId = cpMsg?.content.match(/id="(cp:[^"]+)"/)?.[1] ?? null;
        return call('vability', { action: 'get', ref: 'archive' });
      }
      if (n === 6) return call('fc', { tool: 'archive_recall', action: 'read', blockId: cpBlockId });
      if (n === 7) {
        const parsed = JSON.parse(body.messages.at(-1).content);
        recalledSourceId = parsed.sources?.[0] ?? null;
        return call('fc', { tool: 'archive_recall', action: 'read', blockId: recalledSourceId });
      }
      if (n === 8) {
        recalledOriginalText = JSON.parse(body.messages.at(-1).content).text;
        return { role: 'assistant', content: '已从原文回读' };
      }
      return { role: 'assistant', content: `详细回答第${n}轮：` + '甲乙丙丁'.repeat(28) };
    },
  });

  const main = { isDestroyed: () => false, webContents: fx.event.sender };
  const core = createChatCoreHost({ foldHost: fx.host(), ipcMain: { handle: (key, fn) => handlers.set(key, fn) }, getWindow: () => main, getService: () => null });

  const client = createChatCoreClient({
    api: {
      chatCoreView: (...args) => handlers.get('chat-core:view')(fx.event, ...args),
      chatCoreCommand: (name, body) => {
        commands.push({ name, body });
        return handlers.get('chat-core:command')(fx.event, name, body);
      },
    },
    getScope: () => scope, describe: () => ({}),
    queue: { set: noop },
    history: { confirm: () => true, reconcile: noop, sync: noop, remove: noop },
    stream: { startStreamingMessage: noop, appendStreamChunk: noop, projectStreamTerminal: noop, discardStreamingMessage: noop },
    onPressure: () => panel.refresh(),
    reportError: (msg, e) => errors.push(`${msg}:${e}`),
  });
  const panel = mountComposerContextPressure({
    button, getSelectedItem: () => ({ type: 'agent', id: agent }), getTopicId: () => scope.topicId,
    getSettings: () => ({ enableContextCompaction: true }), getFoldPressure: () => client.foldPressure(scope),
    onCompact: () => errors.push('legacy'), notify: m => errors.push(m),
  });
  const action = doc.querySelector('.vcp-pressure-action-btn.is-primary');

  try {
    // Turn 1-4: build enough completed turns so turns 1-2 can be compacted while 3-4 stay hot tail.
    await fx.send('虎鲸深海测试🐳_TURN1 ' + '说明材料'.repeat(30));
    await fx.send('第二轮需求_TURN2 ' + '约束细节'.repeat(30));
    await fx.send('第三轮热尾_TURN3 ' + '最新背景'.repeat(20));
    await fx.send('第四轮热尾_TURN4 ' + '当前进展'.repeat(20));

    client.watch();
    button.click();
    await t.waitFor(() => {
      const p = panel.getSnapshot().pressure;
      assert.equal(p?.mode, 'idle');
      assert.equal(p?.active, false);
      assert.equal(p?.canRequest, true);
    }, { timeout: 4000 });

    assert.equal(action.disabled, false);
    assert.equal(action.textContent, '立即压缩');
    assert.match(doc.body.textContent, /已折批次 \/ 跨轮点/);
    assert.match(doc.body.textContent, /C1 \/ C2 · T1 \/ T2/);

    const sources = doc.querySelector('.vcp-pressure-sources');
    assert.equal(sources.hidden, false);
    assert.match(sources.textContent, /最近一次输入 · Fold 估算/);
    assert.ok(panel.getSnapshot().pressure.breakdown.parts.message > 0);
    // Click manual idle compact button -> C1 checkpoint created via LLM
    action.click();
    await t.waitFor(() => {
      const p = panel.getSnapshot().pressure;
      assert.equal(p?.checkpoints, 1);
      assert.equal(p?.c1, 1);
      assert.equal(p?.c2, 0);
      assert.equal(p?.manual, 'applied');
    }, { timeout: 4000 });

    assert.equal(commands.length, 1);
    assert.equal(commands[0].name, 'fold-compact');
    assert.equal(commands[0].body.runId, null);
    assert.ok(Number.isSafeInteger(commands[0].body.hop) && commands[0].body.hop >= 1);
    assert.equal(fx.compactRequests.length, 1);
    assert.equal(sources.hidden, true, 'stale breakdown removed after compaction');
    const compactInputText = JSON.stringify(fx.compactRequests[0].messages);
    assert.ok(compactInputText.includes('虎鲸深海测试🐳_TURN1'));
    assert.ok(compactInputText.includes('第二轮需求_TURN2'));
    assert.ok(!compactInputText.includes('第三轮热尾_TURN3'));

    // Turn 5: outbound body carries C1 checkpoint instead of raw turn 1-2; archive_recall reads cp -> b:<run1>:u without .gz grant
    await fx.send('请回读第一轮原文');
    const turn5Msgs = fx.chatRequests[4].messages;
    const turn5Wire = JSON.stringify(turn5Msgs);
    assert.ok(cpBlockId && cpBlockId.startsWith('cp:'));
    assert.ok(turn5Msgs.some(m => typeof m.content === 'string' && m.content.includes(`<context_checkpoint id="${cpBlockId}" tier="C1" covered="2">`)));
    assert.ok(!turn5Wire.includes('虎鲸深海测试🐳_TURN1'));
    assert.ok(turn5Wire.includes('第三轮热尾_TURN3'));
    assert.ok(turn5Wire.includes('第四轮热尾_TURN4'));
    assert.ok(recalledSourceId?.startsWith('b:') && recalledSourceId.endsWith(':u'));
    assert.ok(recalledOriginalText?.includes('虎鲸深海测试🐳_TURN1'));

    // Turn 6 + second manual compact -> recursive C2 merge using structured parent checkpoint
    await fx.send('第六轮追加问题 ' + '继续讨论'.repeat(20));
    await t.waitFor(() => {
      const p = panel.getSnapshot().pressure;
      assert.equal(p?.mode, 'idle');
      assert.equal(p?.canRequest, true);
    }, { timeout: 4000 });
    action.click();
    await t.waitFor(() => {
      const p = panel.getSnapshot().pressure;
      assert.equal(p?.checkpoints, 1);
      assert.equal(p?.c1, 0);
      assert.equal(p?.c2, 1);
      assert.equal(p?.manual, 'applied');
    }, { timeout: 4000 });
    assert.equal(fx.compactRequests.length, 2);
    assert.ok(JSON.stringify(fx.compactRequests[1].messages).includes('前代检查点 cp:'));

    // Cold reopen preserves C2 checkpoint
    client.dispose();
    await fx.reopen();
    const reopenedHist = await fx.readHistoryFile();
    assert.equal(reopenedHist.checkpoints?.length, 1);
    assert.equal(reopenedHist.checkpoints[0].tier, 'C2');

    // Forgetfulness invariant: editing a shadowed turn immediately destroys checkpoint and prevents resurrection
    const rows = await fx.readRows();
    const nextRows = rows.map((r, i) => i === 0 ? { ...r, content: '已修改的第一轮问题' } : r);
    const editRes = await fx.replaceRows(rows, nextRows);
    assert.ok(Number.isSafeInteger(editRes.revision));
    const afterEditHist = await fx.readHistoryFile();
    assert.equal(afterEditHist.checkpoints, undefined);
    await fx.send('修改后确认');
    const afterEditWire = JSON.stringify(fx.chatRequests.at(-1).messages);
    assert.ok(!afterEditWire.includes('虎鲸深海测试🐳_TURN1'));
    assert.ok(!afterEditWire.includes('<context_checkpoint'));
    assert.ok(afterEditWire.includes('已修改的第一轮问题'));
    assert.deepEqual(errors, []);
  } finally {
    client.dispose();
    panel.dispose();
    core.stop();
    dom.window.close();
  }
});

test('cross-turn auto pre-compaction fires silently after turn commit crosses 85% window', async t => {
  const fx = await setupCrossTurn(t, {
    contextTokenLimit: 512,
    answer: n => ({ role: 'assistant', content: `回执${n}：` + '海浪长文本内容'.repeat(28) }),
    compactAnswer: () => '自动快照：前序已压缩。',
  });
  await fx.send('首轮材料_' + '深海测试'.repeat(30));
  await fx.send('次轮材料_' + '洋流记录'.repeat(30));
  await fx.send('第三轮触发_' + '当前问题'.repeat(30));
  await t.waitFor(async () => {
    const hist = await fx.readHistoryFile();
    assert.equal(hist.checkpoints?.length, 1);
    assert.ok(['C1', 'C2'].includes(hist.checkpoints[0].tier));
  }, { timeout: 5000 });
  assert.ok(fx.compactRequests.length >= 1);
});
