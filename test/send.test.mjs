import test from 'node:test';
import assert from 'node:assert/strict';
import { createSend } from '../desktop/vchat/composer/send.mjs';

const empty = { revision: 0, turns: [], live: null };
const turn = { runId: 'r', user: '问', status: 'pending' };
const live = (text, phase = 'running') => ({ runId: 'r', text, phase });
const completed = { revision: 2, turns: [{ ...turn, status: 'completed', assistant: '甲乙' }], live: null };

function fixture(t, methods = {}, options) {
  const states = [], frames = [], reads = [], sends = [];
  let notify, subscriptions = 0, releases = 0;
  const fold = {
    subscribe(fn) {
      subscriptions++;
      notify = fn;
      return () => { releases++; };
    },
    snapshot(scope, revision) {
      reads.push([scope, revision]);
      return methods.snapshot ? methods.snapshot(scope, revision) : empty;
    },
    send(...args) {
      sends.push(args);
      return methods.send(...args);
    },
    stop: methods.stop, retry: methods.retry, remove: methods.remove, steer: methods.steer,
  };
  const sender = createSend(fold, state => states.push(state), rows => frames.push(rows), options);
  t.after(() => {
    sender.dispose();
    assert.equal(subscriptions, 1);
    assert.equal(releases, 1);
  });
  return {
    ...sender, reads, sends, states, frames, notify: scope => notify({ scope }),
    get state() { return states.at(-1); },
    get rows() { return frames.at(-1); },
  };
}

test('运行中仅纯文本可追加，确认后清空输入并显示非错误提示', async t => {
  const steer = t.mock.fn(() => ({ accepted: true }));
  const s = fixture(t, {
    snapshot: () => ({ revision: 1, turns: [turn], live: live('甲') }), steer,
  }, { allowSteer: () => true });
  await s.select('A');
  assert.equal(s.state.canSteer, false);
  const text = '  补充说明\n';
  s.edit(text);
  s.setImages([{ name: '图.png', mimeType: 'image/png', data: 'YWJj' }]);
  assert.equal(s.state.canSteer, false);
  assert.equal(await s.steer(), false);
  assert.equal(steer.mock.callCount(), 0);
  s.setImages([]);
  assert.equal(s.state.canSteer, true);
  assert.equal(s.state.canSend, false);
  assert.equal(await s.steer(), true);
  const [scope, runId, inputId, sent] = steer.mock.calls[0].arguments;
  assert.ok(inputId);
  assert.deepEqual([scope, runId, sent], ['A', 'r', text]);
  assert.equal(s.state.text, '');
  assert.equal(s.state.canSteer, false);
  assert.equal(s.state.status, '已追加补充指令');
  assert.equal(s.state.attention, false);
});

test('追加被拒保留原文，回车重试复用输入 ID，改稿后换 ID', async t => {
  const steer = t.mock.fn(() => ({ error: 'FORBIDDEN' }));
  const s = fixture(t, {
    snapshot: () => ({ revision: 1, turns: [turn], live: live('甲') }), steer,
  }, { allowSteer: () => true });
  await s.select('A');
  const text = '  请保留\n原文  ';
  s.edit(text);
  assert.equal(await s.steer(), false);
  assert.equal(s.state.text, text);
  assert.equal(s.state.status, '当前轮次无法追加，已保留草稿。');
  assert.equal(s.state.attention, true);
  assert.equal(await s.send(), false);
  assert.deepEqual(steer.mock.calls[1].arguments, steer.mock.calls[0].arguments);
  s.edit('改稿');
  steer.mock.mockImplementation(() => ({ accepted: true }));
  assert.equal(await s.send(), true);
  assert.notEqual(steer.mock.calls[2].arguments[2], steer.mock.calls[0].arguments[2]);
  assert.equal(s.state.text, '');
  assert.equal(s.state.attention, false);
  assert.equal(s.sends.length, 0);
});

test('默认或显式关闭追加时，运行中回车不调用桥且保留忙时草稿', async t => {
  for (const options of [undefined, { allowSteer: () => false }]) {
    const steer = t.mock.fn();
    const s = fixture(t, {
      snapshot: () => ({ revision: 1, turns: [turn], live: live('甲') }), steer,
    }, options);
    await s.select('A');
    s.edit('忙时草稿');
    assert.equal(s.state.canSteer, false);
    await s.send();
    assert.equal(steer.mock.callCount(), 0);
    assert.equal(s.sends.length, 0);
    assert.equal(s.state.text, '忙时草稿');
  }
});

test('同修订只替换活动稿，合并通知，终稿不重复，输入不推消息行', async t => {
  const slow = Promise.withResolvers();
  const docs = [
    { revision: 1, turns: [turn], live: live('甲') }, slow.promise,
    { revision: 1, live: live('甲乙') }, completed,
  ];
  const s = fixture(t, { snapshot: () => docs.shift() });
  const opening = s.select('A');
  assert.equal(s.state.phase, 'loading');
  assert.deepEqual(s.rows, []);
  await opening;
  const first = s.rows;
  assert.deepEqual(first, [
    { scope: 'A', runId: 'r', role: 'user', text: '问', state: 'pending' },
    { scope: 'A', runId: 'r', role: 'assistant', text: '甲', state: 'running' },
  ]);
  const count = s.frames.length;
  s.edit('下一问');
  assert.equal(s.frames.length, count);
  assert.equal(s.state.text, '下一问');
  assert.equal(s.state.canSend, false);
  await s.send();
  assert.equal(s.sends.length, 0);
  const reading = s.notify('A');
  const waiting = s.notify('A');
  assert.ok(waiting instanceof Promise);
  for (let i = 0; i < 10000; i++) assert.equal(s.notify('A'), waiting);
  s.notify('B');
  assert.equal(s.reads.length, 2);
  slow.resolve({ revision: 1, live: live('甲') });
  await reading;
  assert.equal(s.frames.length, count + 1);
  assert.equal(s.rows[0], first[0]);
  assert.equal(first[1].text, '甲');
  assert.equal(s.rows[1].text, '甲乙');
  await s.notify('A');
  assert.deepEqual(s.reads, [['A', -1], ['A', 1], ['A', 1], ['A', 1]]);
  assert.deepEqual(s.rows, [
    { ...first[0], state: 'completed' }, { ...first[1], text: '甲乙', state: 'completed' },
  ]);
  assert.equal(s.state.phase, 'idle');
  assert.equal(s.state.canSend, true);
});

test('主窗同修订复用历史数组，活动稿独立替换，结算与切页清空旧稿', async t => {
  const fixed = Array.from({ length: 511 }, (_, i) => ({ ...completed.turns[0], runId: 'old-' + i }));
  const docs = [
    { revision: 1023, turns: [...fixed, turn], live: live('甲') },
    { revision: 1023, live: live('甲乙') },
    { revision: 1023, live: live('修订', 'saving') },
    { revision: 1024, turns: [...fixed, ...completed.turns], live: live('残稿', 'saving') },
    { revision: 1024, turns: [...fixed, ...completed.turns], live: null },
  ];
  let notify;
  const fold = { snapshot: () => docs.shift(), subscribe(fn) { notify = fn; return () => {}; } };
  const frames = [];
  const sender = createSend(fold, () => {}, (rows, draft) => frames.push({ rows, draft }), { splitDraft: true });
  t.after(() => sender.dispose());
  await sender.select('A');
  const { rows, draft } = frames.at(-1);
  assert.equal(rows.length, 1023);
  assert.ok(Object.isFrozen(rows) && Object.isFrozen(draft));
  assert.equal(draft.text, '甲');
  for (const text of ['甲乙', '修订']) {
    await notify({ scope: 'A' });
    assert.equal(frames.at(-1).rows, rows);
    assert.equal(frames.at(-1).draft.text, text);
    assert.equal(draft.text, '甲');
  }
  await notify({ scope: 'A' });
  const final = frames.at(-1);
  assert.equal(final.draft, undefined);
  assert.equal(final.rows.length, 1024);
  assert.equal(final.rows.at(-1).text, '甲乙');
  assert.equal(final.rows[0], rows[0]);
  await sender.select('B');
  assert.equal(frames.at(-1).draft, undefined);
  assert.equal(frames.at(-1).rows[0].scope, 'B');
});

test('终稿先于 settled 公布：同修订 saving 不重复推行，下一轮仍显示活动稿', async t => {
  const docs = [
    { revision: 1, turns: [turn], live: live('甲乙', 'saving') },
    { ...completed, live: live('甲乙', 'saving') },
    { revision: 2, live: live('迟到片段', 'saving') },
    { revision: 2, live: null },
    { revision: 3, turns: [...completed.turns, { ...turn, runId: 'next' }],
      live: { ...live('甲乙', 'saving'), runId: 'next' } },
  ];
  const s = fixture(t, { snapshot: () => docs.shift() });
  await s.select('A');
  assert.deepEqual(s.rows[1], { scope: 'A', runId: 'r', role: 'assistant', text: '甲乙', state: 'saving' });
  s.edit('下一问');
  await s.notify('A');
  const final = s.rows, count = s.frames.length;
  assert.deepEqual(final, [
    { scope: 'A', runId: 'r', role: 'user', text: '问', state: 'completed' },
    { scope: 'A', runId: 'r', role: 'assistant', text: '甲乙', state: 'completed' },
  ]);
  await s.notify('A');
  assert.equal(s.state.phase, 'saving');
  assert.equal(s.state.canSend, false);
  await s.notify('A');
  assert.equal(s.frames.length, count);
  assert.equal(s.state.canSend, true);
  assert.equal(s.state.text, '下一问');
  await s.notify('A');
  assert.equal(s.rows.length, 4);
  assert.equal(s.rows[1], final[1]);
  assert.deepEqual(s.rows[3], { scope: 'A', runId: 'next', role: 'assistant', text: '甲乙', state: 'saving' });
});

test('同修订只屏蔽已结算的 runId，不按正文或阶段过滤其他轮次', async t => {
  const saving = live('甲乙', 'saving');
  const docs = [completed, { revision: 2, live: { ...saving, runId: 'next' } }, { revision: 2, live: saving }];
  const s = fixture(t, { snapshot: () => docs.shift() });
  await s.select('A');
  const history = s.rows;
  await s.notify('A');
  assert.deepEqual(s.rows, [...history, { scope: 'A', runId: 'next', role: 'assistant', text: '甲乙', state: 'saving' }]);
  await s.notify('A');
  assert.equal(s.rows, history);
});

for (const status of ['cancelled', 'failed', 'interrupted']) {
  test(`停止未确认后历史已为 ${status}，saving 残稿不能恢复助手行`, async t => {
    const docs = [
      { revision: 1, turns: [turn], live: live('片段') },
      { revision: 1, live: live('片段') },
      { revision: 2, turns: [{ ...turn, status }], live: live('片段', 'saving') },
      { revision: 2, live: live('迟到片段', 'saving') },
      { revision: 2, live: null },
    ];
    const s = fixture(t, { snapshot: () => docs.shift(), stop() { throw new Error('断开'); } });
    await s.select('A');
    s.edit('下一问');
    await s.stop();
    assert.equal(s.state.status, '操作未确认。');
    assert.equal(s.rows[1].text, '片段');
    await s.notify('A');
    assert.equal(s.state.status, '正在保存…');
    assert.deepEqual(s.rows, [{ scope: 'A', runId: 'r', role: 'user', text: '问', state: status }]);
    const count = s.frames.length;
    await s.notify('A');
    await s.notify('A');
    assert.equal(s.frames.length, count);
    assert.equal(s.state.text, '下一问');
    assert.equal(s.state.canSend, true);
  });
}

test('满页追加与提交仅创建变化行，历史修订不沿用旧正文，换页不复用旧 scope', async t => {
  const prefix = Array.from({ length: 511 }, (_, i) => ({ ...completed.turns[0], runId: `r${i}` }));
  const docs = [prefix, [...prefix, turn], [...prefix, ...completed.turns],
    [{ ...prefix[0], assistant: '更正' }, ...prefix.slice(1)], prefix];
  let revision = 0;
  const s = fixture(t, { snapshot: () => ({ turns: docs.shift(), revision: ++revision, live: null }) });
  await s.select('A');
  const initial = s.rows;
  await s.notify('A');
  const pending = s.rows;
  const replacements = prior => s.rows.filter((r, i) => r !== prior[i]).length;
  assert.equal(replacements(initial), 1);
  await s.notify('A');
  assert.equal(replacements(pending), 2);
  assert.equal(pending.at(-1).state, 'pending');
  assert.equal(s.rows.at(-1).state, 'completed');
  await s.notify('A');
  assert.equal(s.rows[1].text, '更正');
  assert.equal(initial[1].text, '甲乙');
  await s.select('B');
  assert.ok(s.rows.every(r => r.scope === 'B'));
});

test('切页立即清空；A → B → A 串行重读 A，丢弃迟到结果，销毁后不再推送', async t => {
  const oldA = Promise.withResolvers(), oldB = Promise.withResolvers(), last = Promise.withResolvers();
  const docs = [completed, oldA.promise, oldB.promise, empty, last.promise];
  const s = fixture(t, { snapshot: () => docs.shift() });
  await s.select('A');
  s.edit('A 稿');
  const a = s.notify('A');
  const b = s.select('B');
  assert.deepEqual(s.rows, []);
  assert.equal(s.state.text, '');
  s.edit('B 稿');
  const again = s.select('A');
  assert.equal(s.state.text, 'A 稿');
  assert.equal(s.state.canSend, false);
  assert.equal(s.reads.length, 3);
  const count = s.states.length, frames = s.frames.length;
  oldB.reject(new Error('迟到'));
  oldA.resolve(completed);
  await Promise.all([a, b, again]);
  assert.deepEqual(s.reads, [['A', -1], ['A', 2], ['B', -1], ['A', -1]]);
  assert.equal(s.states.length, count + 1);
  assert.equal(s.state.phase, 'idle');
  assert.ok(s.frames.slice(frames).every(rows => !rows.length));
  const pending = s.notify('A');
  const before = s.frames.length;
  s.dispose();
  s.notify('A');
  last.resolve(completed);
  await pending;
  assert.equal(s.frames.length, before);
  assert.equal(s.states.length, count + 1);
  assert.equal(s.reads.length, 5);
});

test('双击只发送一次，迟到确认不能清掉改回原文的新意图，也不刷新别页', async t => {
  const ack = Promise.withResolvers();
  const s = fixture(t, { send: () => ack.promise });
  await s.select('A');
  s.edit('原文');
  const sending = s.send();
  assert.equal(s.state.phase, 'sending');
  assert.equal(s.state.status, '发送中');
  assert.equal(s.state.attention, false);
  await s.send();
  assert.equal(s.sends.length, 1);
  s.edit('新稿');
  s.edit('原文');
  await s.select('B');
  s.edit('另页');
  const count = s.states.length;
  ack.resolve({ runId: 'r', status: 'pending' });
  await sending;
  assert.equal(s.states.length, count);
  assert.equal(s.reads.length, 2);
  assert.equal(s.state.text, '另页');
  await s.select('A');
  assert.equal(s.state.text, '原文');
  await s.send();
  assert.notEqual(s.sends[0][1], s.sends[1][1]);
  assert.equal(s.state.text, '');
});

test('收到确认即清已发版本，不等慢快照，快照到达不改新稿', async t => {
  const slow = Promise.withResolvers();
  const s = fixture(t, {
    snapshot: (_, revision) => revision < 0 ? empty : slow.promise,
    send: () => ({ runId: 'r', status: 'pending' }),
  });
  await s.select('A');
  s.edit('问');
  const sending = s.send();
  assert.equal(s.state.text, '问');
  await Promise.resolve();
  assert.equal(s.reads.length, 2);
  assert.equal(s.state.text, '');
  s.edit('下一问');
  slow.resolve({ revision: 1, turns: [turn], live: live('甲') });
  await sending;
  assert.equal(s.state.text, '下一问');
  assert.equal(s.state.phase, 'running');
});

test('丢失确认后保留原文和请求 ID；历史已完成时人工重送只确认一次', async t => {
  const accepted = new Set();
  const s = fixture(t, {
    snapshot: () => accepted.size ? completed : empty,
    async send(scope, id) {
      if (accepted.has(id)) return { runId: 'r', status: 'completed' };
      accepted.add(id);
      throw new Error('ACK lost');
    },
  });
  await s.select('A');
  s.edit('问');
  await s.send();
  assert.equal(s.state.phase, 'error');
  assert.match(s.state.status, /确认/);
  assert.equal(s.state.text, '问');
  assert.equal(s.state.canSend, true);
  await s.send();
  const id = s.sends[0][1];
  assert.ok(id);
  assert.deepEqual(s.sends, [['A', id, 0, '问'], ['A', id, 2, '问']]);
  assert.equal(accepted.size, 1);
  assert.equal(s.state.text, '');
  assert.equal(s.rows.length, 2);
});

test('BUSY、STALE、写入失败保留原样草稿，不自动派发', async t => {
  const errors = ['BUSY', 'STALE', 'STORAGE'];
  const s = fixture(t, { send: () => ({ error: errors.shift() }) });
  await s.select('A');
  s.edit('  ');
  assert.equal(s.state.canSend, false);
  s.edit('  问\n');
  for (const status of [/还在回复/, /历史已更新/, /不可写/]) {
    await s.send();
    assert.equal(s.state.text, '  问\n');
    assert.equal(s.state.phase, 'error');
    assert.match(s.state.status, status);
  }
  assert.equal(s.sends.length, 3);
});

for (const [op, phase] of [['stop', 'running'], ['retry', 'unsaved']]) {
  test(`${op} 拒绝立即提示，不等快照，不改按钮、消息行或草稿，完成后解除`, async t => {
    const slow = Promise.withResolvers();
    const docs = [{ revision: 1, turns: [turn], live: live('甲', phase) }, slow.promise, completed];
    const s = fixture(t, { snapshot: () => docs.shift(), [op]: async () => { throw new Error('断开'); } });
    await s.select('A');
    s.edit('下一问');
    const before = s.state, count = s.frames.length;
    const pending = s[op]();
    await Promise.resolve();
    assert.equal(before.attention, false);
    assert.deepEqual(s.state, { ...before, status: '操作未确认。', attention: true });
    assert.equal(s.frames.length, count);
    slow.resolve({ revision: 1, live: live('甲乙', phase) });
    await pending;
    s.edit('改稿');
    assert.equal(s.state.status, '操作未确认。');
    await s.notify('A');
    assert.deepEqual(s.state, { scope: 'A', text: '改稿', phase: 'idle', status: '就绪', canSend: true, canSteer: false, attention: false });
  });
}

test('停止未确认不覆盖发送确认错误，读取失败优先，恢复后只提示当前阶段', async t => {
  const docs = [empty, { revision: 1, turns: [turn], live: live('甲') }, { error: '读取失败' },
    { revision: 1, live: live('甲') }, { revision: 1, live: live('甲乙', 'saving') }, completed];
  const s = fixture(t, {
    snapshot: () => docs.shift(),
    send() { throw new Error('ACK lost'); },
    stop() { throw new Error('断开'); },
  });
  await s.select('A');
  s.edit('问');
  await s.send();
  await s.stop();
  assert.equal(s.state.status, '无法读取，请重新打开。');
  assert.equal(s.state.attention, true);
  await s.notify('A');
  assert.equal(s.state.status, '操作未确认。');
  assert.equal(s.state.attention, true);
  await s.notify('A');
  assert.equal(s.state.status, '正在保存…');
  await s.notify('A');
  assert.equal(s.state.status, '未收到确认，可用原文重试。');
  assert.equal(s.state.text, '问');
});

test('重试迟到拒绝不串到同 run 的下一轮未保存、其他 run 或回切页', async t => {
  const unsaved = { revision: 1, turns: [turn], live: live('甲', 'unsaved') };
  const saving = { revision: 1, live: live('甲', 'saving') };
  const next = { revision: 3, turns: [...completed.turns, { ...turn, runId: 'next' }],
    live: { ...unsaved.live, runId: 'next' } };
  for (const changes of [[saving, unsaved], [next], [empty, unsaved]]) {
    const late = Promise.withResolvers();
    let doc = unsaved;
    const s = fixture(t, { snapshot: () => doc, retry: () => late.promise });
    await s.select('A');
    const pending = s.retry();
    for (doc of changes) await s.select(doc === empty ? 'B' : 'A');
    const count = s.states.length;
    late.reject(new Error('迟到'));
    await pending;
    doc = empty;
    await s.notify('A');
    assert.ok(s.states.slice(count).every(state => state.status !== '操作未确认。'));
    assert.equal(s.state.phase, 'idle');
  }
});

test('保存失败阻止发送，重试仅保存原 run，终态恢复草稿可发', async t => {
  const retries = [];
  const docs = [
    { revision: 1, turns: [turn], live: live('甲乙', 'saving') },
    { revision: 1, live: live('甲乙', 'unsaved') }, completed,
  ];
  const s = fixture(t, { snapshot: () => docs.shift(), retry: (...args) => retries.push(args) });
  await s.select('A');
  assert.equal(s.state.phase, 'saving');
  await s.retry();
  await s.notify('A');
  s.edit('下一问');
  assert.equal(s.state.phase, 'unsaved');
  assert.equal(s.rows[1].state, 'unsaved');
  assert.equal(s.rows[1].text, '甲乙');
  assert.equal(s.state.canSend, false);
  await s.send();
  await s.stop();
  await s.retry();
  assert.deepEqual(retries, [['A', 'r']]);
  assert.equal(s.sends.length, 0);
  assert.equal(s.state.text, '下一问');
  assert.equal(s.state.canSend, true);
  assert.equal(s.rows.length, 2);
  assert.equal(s.rows[1].state, 'completed');
});

test('首字前展示同键空草稿，停止只传当前 run，取消/失败/中断只留用户行', async t => {
  const stops = [];
  const turns = ['failed', 'interrupted'].map(status => ({ ...turn, runId: status, status }));
  const docs = [
    { revision: 5, turns: [...turns, turn], live: live('') },
    { revision: 5, live: live('片段') }, { revision: 5, live: null },
    { revision: 6, turns: [...turns, { ...turn, status: 'cancelled' }], live: null },
  ];
  const s = fixture(t, { snapshot: () => docs.shift(), stop: (...args) => stops.push(args) });
  await s.select('A');
  assert.equal(s.state.phase, 'running');
  assert.equal(s.state.status, '正在回复');
  assert.equal(s.state.attention, false);
  assert.equal(s.rows.length, 4);
  assert.deepEqual(s.rows.at(-1), { scope: 'A', runId: 'r', role: 'assistant', text: '', state: 'running' });
  s.edit('下一问');
  await s.notify('A');
  assert.equal(s.state.status, '正在回复');
  assert.equal(s.rows.length, 4);
  await s.stop();
  assert.equal(s.rows.length, 3);
  await s.notify('A');
  await s.stop();
  assert.deepEqual(stops, [['A', 'r']]);
  assert.ok(s.rows.every(r => r.role === 'user'));
  assert.deepEqual(s.rows.map(r => r.state), ['failed', 'interrupted', 'cancelled']);
});

test('首发只建一次，提交期间改稿和切助手不串页，原文送到新 scope', async t => {
  const slow = Promise.withResolvers();
  const s = fixture(t, { send: () => ({ runId: 'r' }) });
  const owner = {};
  let count = 0;
  s.compose(owner, agent => { assert.equal(agent, owner); count++; return slow.promise; });
  s.edit('   ');
  await s.send();
  assert.equal(count, 0);
  s.edit('第一条');
  const pending = s.send();
  await s.send();
  s.edit('第二条');
  await s.select('other', {});
  s.edit('另一页');
  slow.resolve('new');
  await pending;
  assert.equal(count, 1);
  assert.deepEqual(s.sends.map(([scope,,rev,text]) => [scope, rev, text]), [['new', 0, '第一条']]);
  assert.equal(s.state.text, '另一页');
  await s.select('new', owner);
  assert.equal(s.state.text, '第二条');
});

test('首发登记失败保留草稿，手动建题可接续，未授权时不发', async t => {
  const s = fixture(t);
  const owner = {};
  s.compose(owner, async () => { throw new Error('STORAGE'); });
  s.edit('草稿');
  await s.send();
  assert.equal(s.state.phase, 'error');
  assert.equal(s.state.canSend, true);
  assert.deepEqual(s.reads, []);
  await s.select('manual', owner);
  assert.equal(s.state.text, '草稿');
  assert.equal(s.sends.length, 0);
});

test('空助手不能向旧话题发送，旧快照迟到不回填，切回恢复草稿', async t => {
  const slow = Promise.withResolvers();
  const s = fixture(t, { snapshot: () => slow.promise });
  const pending = s.select('A');
  s.edit('未发草稿');
  s.select(null);
  slow.resolve(completed);
  await pending;
  s.notify('A');
  s.edit('错误目标');
  await s.send();
  assert.equal(s.state.phase, 'empty');
  assert.deepEqual(s.rows, []);
  assert.deepEqual(s.sends, []);
  assert.deepEqual(s.reads, [['A', -1]]);
  await s.select('A');
  assert.equal(s.state.text, '未发草稿');
  assert.equal(s.rows.length, 2);
});

test('多模态图片草稿：纯图可发、发送携带 images 并在确认后清空，历史行保留 images', async t => {
  const sampleImg = { name: 'whale.png', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
  let stored = empty;
  const s = fixture(t, {
    snapshot: () => stored,
    send(scope, requestId, base, text, images) {
      stored = {
        revision: base + 2,
        turns: [{ runId: 'r-img', user: text, images, status: 'completed', assistant: '看到小蓝鲸了' }],
        live: null,
      };
      return { runId: 'r-img', revision: base + 1, status: 'pending' };
    },
  });
  await s.select('A');
  assert.equal(s.state.canSend, false);
  s.setImages([sampleImg]);
  assert.equal(s.state.canSend, true);
  assert.equal(s.state.images.length, 1);
  await s.send();
  assert.equal(s.sends.length, 1);
  assert.equal(s.sends[0][3], '');
  assert.deepEqual(s.sends[0][4], [sampleImg]);
  assert.equal(s.state.images, undefined);
  assert.equal(s.rows[0].images.length, 1);
  assert.equal(s.rows[0].images[0].name, 'whale.png');
  assert.equal(s.rows[1].text, '看到小蓝鲸了');
});

test('删除整轮按当前修订重读，保留未发草稿；失败提示后允许重试', async t => {
  const docs = [completed, { ...completed, revision: 5 }, { ...empty, revision: 6 }];
  const remove = t.mock.fn((scope, id, revision) => revision === 2 ? { error: 'STALE' } : { ok: true, user: '问' });
  const s = fixture(t, { snapshot: () => docs.shift(), remove });
  await s.select('A');
  s.edit('下一问');
  assert.equal(await s.removeTurn('r'), false);
  assert.match(s.state.status, /历史已更新/);
  assert.equal(s.rows.length, 2);
  assert.equal(await s.removeTurn('r'), true);
  assert.deepEqual(remove.mock.calls.map(c => c.arguments), [['A', 'r', 2], ['A', 'r', 5]]);
  assert.deepEqual(s.reads, [['A', -1], ['A', 2], ['A', 5]]);
  assert.deepEqual(s.rows, []);
  assert.equal(s.state.text, '下一问');
  assert.equal(s.state.attention, false);
  assert.deepEqual(s.sends, []);
});

test('撤回图文置于原稿前，合并最多八张冻结图片，清除旧请求及发送错误', async t => {
  const image = { name: '原图.png', mimeType: 'image/png', data: 'YWJj' };
  const draft = Array.from({ length: 8 }, (_, i) => ({ ...image, name: `${i}.png` }));
  let doc = completed;
  const s = fixture(t, {
    snapshot: () => doc, send: () => ({ error: 'STORAGE' }),
    remove() {
      doc = { ...empty, revision: 3 };
      return { ok: true, revision: 3, user: '  原文 ', images: [image] };
    },
  });
  await s.select('A');
  s.edit(' 未发\n');
  s.setImages(draft);
  await s.send();
  assert.equal(s.state.phase, 'error');
  assert.equal(await s.recallTurn('r'), true);
  assert.deepEqual(s.rows, []);
  assert.equal(s.state.text, '  原文 \n 未发\n');
  assert.deepEqual(s.state.images, [image, ...draft.slice(0, 7)]);
  assert.ok(Object.isFrozen(s.state.images) && s.state.images.every(Object.isFrozen));
  assert.equal(s.state.attention, false);
  assert.equal(s.state.canSend, true);
  assert.equal(s.sends.length, 1);
  await s.send();
  assert.notEqual(s.sends[0][1], s.sends[1][1]);
  assert.equal(s.sends[1][2], 3);
});

test('撤回迟到仅回填原页，纯图不插入空行，未确认只重读不改稿', async t => {
  const late = Promise.withResolvers();
  const image = { name: '原图.png', mimeType: 'image/png', data: 'YWJj' };
  const s = fixture(t, {
    snapshot: () => completed,
    remove(scope) {
      if (scope === 'A') return late.promise;
      if (scope === 'B') return { ok: true, user: '', images: [image] };
      throw Error('断开');
    },
  });
  await s.select('A');
  s.edit('  ');
  const pending = s.recallTurn('r');
  await s.select('B');
  s.edit('B 稿');
  const count = s.states.length;
  late.resolve({ ok: true, user: ' 原文\n' });
  assert.equal(await pending, true);
  assert.equal(s.states.length, count);
  assert.equal(s.reads.length, 2);
  assert.equal(await s.recallTurn('r'), true);
  assert.equal(s.state.text, 'B 稿');
  assert.deepEqual(s.state.images, [image]);
  await s.select('A');
  assert.equal(s.state.text, ' 原文\n');
  await s.select('C');
  s.edit('C 稿');
  assert.equal(await s.recallTurn('r'), false);
  assert.match(s.state.status, /未能撤回/);
  assert.equal(s.state.text, 'C 稿');
  assert.deepEqual(s.reads.at(-1), ['C', 2]);
});

test('未选页、未登记、加载、活动、发送或销毁时不调用删除桥', async t => {
  const remove = t.mock.fn();
  const docs = [{ ...completed, live: live('回复') }, completed, completed];
  const s = fixture(t, { snapshot: () => docs.shift(), remove, send: () => ({ runId: 'next' }) });
  const blocked = async () => {
    assert.equal(await s.removeTurn('r'), false);
    assert.equal(await s.recallTurn('r'), false);
    assert.equal(remove.mock.callCount(), 0);
  };
  await blocked();
  s.compose({}, async () => 'local');
  await blocked();
  const opening = s.select('A');
  const loading = s.removeTurn('r');
  assert.equal(await loading, false);
  await opening;
  await blocked();
  await s.notify('A');
  s.edit('下一问');
  const sending = s.send();
  await blocked();
  await sending;
  s.dispose();
  await blocked();
});

test('resend：失败或中断轮次可一键重发原文与图片；运行中则仅回填草稿不抢发', async t => {
  const sampleImg = { name: 'retry.png', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
  let stored = {
    revision: 2,
    turns: [{ runId: 'r-fail', user: '帮我看图', images: [sampleImg], status: 'failed', partial: '', failure: 'TIMEOUT' }],
    live: null,
  };
  const s = fixture(t, {
    snapshot: () => stored,
    send(scope, requestId, base, text, images) {
      stored = {
        revision: base + 2,
        turns: [
          ...stored.turns,
          { runId: 'r-ok', user: text, images, status: 'completed', assistant: '重试成功' },
        ],
        live: null,
      };
      return { runId: 'r-ok', revision: base + 1, status: 'pending' };
    },
  });
  await s.select('A');
  await s.resend('帮我看图', [sampleImg]);
  assert.equal(s.sends.length, 1);
  assert.equal(s.sends[0][3], '帮我看图');
  assert.deepEqual(s.sends[0][4], [sampleImg]);
  assert.equal(s.rows.at(-1).text, '重试成功');

  stored = { ...stored, revision: stored.revision + 1, live: live('忙碌中') };
  await s.notify('A');
  await s.resend('忙碌时回填', [sampleImg]);
  assert.equal(s.sends.length, 1);
  assert.equal(s.state.text, '忙碌时回填');
  assert.equal(s.state.images.length, 1);
});
