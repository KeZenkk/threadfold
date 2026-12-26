'use strict';
const $ = id => document.getElementById(id);
const scope = $('scope');
const draft = $('draft');
const pages = new Map([...scope.options].map(o => [o.value, {
  id: o.value, revision: -1, turns: [], text: '', edit: 0, error: '', live: null,
}]));
const current = () => pages.get(scope.value);
const states = { cancelled: '已停止', interrupted: '上次运行中断', failed: '未能完成回复' };
const errors = { BUSY: '当前页还在回复，已保留草稿。', STALE: '历史已更新，请确认后再发。',
  STORAGE: '历史不可写或已更改，请检查文件。', FULL: '历史或磁盘已满。', CLOSED: '正在关闭，请保存后重开。' };
let rendered;
function paint(p) {
  if (p !== current()) return;
  const { live } = p;
  const main = document.querySelector('main');
  const follow = main.scrollHeight - main.clientHeight - main.scrollTop < 60;
  if (rendered !== p.turns) {
    const fragment = document.createDocumentFragment();
    function line(kind, text) {
      const el = document.createElement('p');
      el.className = kind;
      el.textContent = text;
      fragment.append(el);
    }
    for (const t of p.turns) {
      line('user', t.user);
      if (t.status === 'completed') line('assistant', t.assistant);
      else if (t.status !== 'pending') line('note', states[t.status]);
    }
    $('log').replaceChildren(fragment);
    rendered = p.turns;
  }
  $('live').hidden = !live;
  $('live').textContent = live?.text || '';
  $('stop').hidden = live?.phase !== 'running';
  $('retry').hidden = live?.phase !== 'unsaved';
  $('send').disabled = p.revision < 0 || !!p.sending || !!live || !p.text.trim();
  $('status').textContent = live?.phase === 'unsaved' ? '未保存，请重试或先复制结果。' :
    p.error || (live ? '回复中 · 可继续写草稿' : p.revision < 0 ? '正在读页…' : p.sending ? '提交中…' : '就绪');
  if (follow) main.scrollTop = main.scrollHeight;
}

// Events are invalidations only. A slow window pulls one current snapshot,
// never a backlog of deltas, even across a reload or a topic switch.
async function refresh(p) {
  p.dirty = true;
  if (p.reading) return;
  p.reading = true;
  try {
    while (p.dirty) {
      p.dirty = false;
      const doc = await window.fold.snapshot(p.id, p.revision);
      if (doc.error) throw new Error(doc.error);
      if (doc.turns) p.turns = doc.turns;
      p.revision = doc.revision;
      p.live = doc.live;
      paint(p);
    }
  } catch { p.error = '无法读取，请重新打开。'; paint(p); }
  finally { p.reading = false; }
}
async function send() {
  const p = current();
  if ($('send').disabled) return;
  const edit = p.edit;
  p.requestId ??= crypto.randomUUID();
  p.sending = true;
  p.error = '';
  paint(p);
  try {
    const ack = await window.fold.send(p.id, p.requestId, p.revision, p.text);
    if (ack.error) p.error = errors[ack.error] || '未接收，草稿保留。';
    else if (p.edit === edit) {
      p.text = '';
      p.requestId = null;
      if (current() === p) draft.value = '';
    }
  } catch { p.error = '未收到确认，可用原文重试。'; }
  finally { p.sending = false; refresh(p); }
}
function select() {
  const p = current();
  draft.value = p.text;
  paint(p);
  refresh(p);
}
draft.oninput = () => {
  const p = current();
  p.text = draft.value;
  p.edit++;
  p.error = '';
  p.requestId = null;
  paint(p);
};
draft.onkeydown = event => {
  if (!event.isComposing && event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    send();
  }
};
scope.onchange = select;
$('send').onclick = send;
for (const op of ['stop', 'retry']) {
  $(op).onclick = async () => {
    const p = current();
    if (!p.live) return;
    try { await window.fold[op](p.id, p.live.runId); }
    catch { p.error = '操作未确认。'; }
    refresh(p);
  };
}
const unsubscribe = window.fold.subscribe(({ scope: id }) => {
  if (scope.value === id) refresh(current());
});
window.addEventListener('pagehide', unsubscribe, { once: true });
select();
