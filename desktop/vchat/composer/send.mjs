// 提取自 desktop/page.js；按话题保留草稿、切换发送/停止交互参考 lioensky/VCPChat 及其贡献者：
// https://github.com/lioensky/VCPChat/tree/7e73ac542b5abd82bbef4b400d0082bccc41406e/modules/renderer
// mainChatDraftOwner.js、mainChatSendOwner.js（CC BY-NC-SA 4.0：https://creativecommons.org/licenses/by-nc-sa/4.0/）。
// Threadfold 只接 fold，不接旧桥、队列或 DOM。

const labels = {
  loading: '正在读页…', idle: '就绪', sending: '发送中', running: '正在回复',
  saving: '正在保存…', unsaved: '未保存，请重试或先复制结果。',
};
const errors = {
  BUSY: '当前页还在回复，已保留草稿。', STALE: '历史已更新，请确认后再发。',
  STORAGE: '历史不可写或已更改，请检查文件。', FULL: '磁盘空间不足，请清理后重试。',
  CLOSED: '正在关闭，请保存后重开。', UNSAVED: labels.unsaved,
};

import { sameRowImages } from '../render/bubble.mjs';

function row(scope, runId, role, text, state, prior, activity, failure, images) {
  // select() clears history on scope changes. Never assume a revision is append-only.
  if (prior && prior.runId === runId && prior.role === role && prior.state === state &&
      prior.text === text && prior.failure === failure && sameRowImages(prior.images, images)) return prior;
  const item = { scope, runId, role, text, state };
  if (activity) item.activity = activity;
  if (failure) item.failure = failure;
  if (images?.length) item.images = Object.freeze(images.map(img => Object.freeze({ ...img })));
  return Object.freeze(item);
}

function project(scope, turns, prior) {
  const rows = [];
  for (const { runId, user, images, status, assistant, partial, failure } of turns) {
    rows.push(row(scope, runId, 'user', user, status, prior[rows.length], undefined, failure, images));
    const text = status === 'completed' ? assistant : partial;
    if (text) rows.push(row(scope, runId, 'assistant', text, status, prior[rows.length]));
  }
  return Object.freeze(rows);
}

// 只有最后一轮能活动。finish 先公布终态、live 后退出，同轮此时只显示历史。
function showsDraft(last, run) {
  return (run?.phase === 'running' || run?.text || run?.activity) && (run.runId !== last?.runId || last.state === 'pending');
}

export function createSend(fold, onState, onRows, { splitDraft = false, allowSteer = () => false } = {}) {
  const drafts = new Map();
  let current, revision, history, live, operation, readError;
  let generation = 0;
  let disposed = false;

  function canSend() {
    return (current.create || revision >= 0) && !readError && !current.sending && !live &&
      (!!current.text.trim() || !!current.images?.length);
  }

  function canSteer() {
    return Boolean(current?.scope && live?.phase === 'running' && !readError && !current.sending &&
      current.text.trim() && !current.images?.length && typeof fold.steer === 'function' && allowSteer());
  }

  function publish() {
    const { scope, text, images = [], sending, error } = current;
    let phase = sending ? 'sending' : 'idle';
    if (error) phase = 'error';
    if (!current.create && revision < 0) phase = 'loading';
    if (readError) phase = 'error';
    if (live) phase = live.phase;
    const issue = readError || operation?.error || (phase === 'error' && error);
    const payload = {
      scope, text, canSend: canSend(), canSteer: canSteer(), phase,
      status: issue || operation?.notice || labels[phase], attention: !!issue,
    };
    if (images.length) payload.images = images;
    onState(payload);
  }

  function apply(doc) {
    const { scope } = current;
    const changed = revision !== doc.revision;
    if (changed) history = project(scope, doc.turns, history);
    revision = doc.revision;
    const previous = live;
    live = doc.live;
    readError = '';
    const stageChanged = previous?.runId !== live?.runId || previous?.phase !== live?.phase;
    if (stageChanged) operation = null;
    if (changed || stageChanged || previous?.text !== live?.text || previous?.activity !== live?.activity) {
      const last = history.at(-1);
      if (showsDraft(last, live)) {
        const tail = row(scope, live.runId, 'assistant', live.text, live.phase, undefined, live.activity);
        if (splitDraft) onRows(history, tail);
        else onRows(Object.freeze(history.concat(tail)));
      } else if (changed || showsDraft(last, previous)) {
        onRows(history);
      }
    }
    publish();
  }

  // 通知只标脏。读锁跟随话题，历史只属于这一次选页；A → B → A 也不能接收旧 A 的结果。
  function refresh(draft) {
    if (current !== draft) return;
    draft.dirty = true;
    if (draft.reading) return draft.reading.promise;
    draft.reading = Promise.withResolvers();
    return drain(draft);
  }

  async function drain(draft) {
    try {
      while (current === draft && draft.dirty) {
        draft.dirty = false;
        const page = generation;
        let doc;
        try {
          doc = await fold.snapshot(draft.scope, revision);
          if (doc.error) throw new Error(doc.error);
        } catch {
          if (page === generation) {
            readError = '无法读取，请重新打开。';
            publish();
          }
          continue;
        }
        if (page === generation) apply(doc);
      }
    } finally {
      draft.reading.resolve();
      draft.reading = null;
    }
  }

  const unsubscribe = fold.subscribe(({ scope }) => {
    if (current?.scope === scope) return refresh(current);
  });

  // A local draft is keyed by the assistant object, never an IPC scope.
  function compose(owner, create) {
    if (disposed) return;
    if (!drafts.has(owner)) drafts.set(owner, { owner, create, text: '', images: [] });
    activate(drafts.get(owner));
  }

  function attach(draft, scope) {
    drafts.delete(draft.owner);
    delete draft.owner;
    delete draft.create;
    draft.scope = scope;
    drafts.set(scope, draft);
  }

  function select(scope, owner) {
    if (disposed) return;
    if (scope === null) {
      generation++;
      current = history = live = operation = null;
      onRows([]);
      onState({ scope, text: '', canSend: false, canSteer: false, phase: 'empty', status: '请先新建话题', attention: false });
      return;
    }
    if (current?.scope === scope) return refresh(current);
    if (owner && current?.owner === owner && !current.sending) attach(current, scope);
    if (!drafts.has(scope)) drafts.set(scope, { scope, text: '', images: [] });
    activate(drafts.get(scope));
    return refresh(current);
  }

  function activate(draft) {
    current = draft;
    generation++;
    revision = -1;
    history = Object.freeze([]);
    live = operation = null;
    readError = '';
    onRows(history);
    publish();
  }

  function edit(text) {
    if (!current || current.text === text) return;
    current.text = text;
    current.requestId = null;
    current.inputId = null;
    current.error = '';
    publish();
  }

  function setImages(nextList) {
    if (!current) return;
    const normalized = Array.isArray(nextList)
      ? nextList.slice(0, 8).map(({ name, mimeType, data }) => Object.freeze({ name, mimeType, data }))
      : [];
    if (sameRowImages(current.images, normalized)) return;
    current.images = normalized;
    current.requestId = null;
    current.error = '';
    publish();
  }

  async function steer() {
    if (!canSteer()) return false;
    const draft = current;
    const text = draft.text;
    const targetRunId = live.runId;
    draft.inputId ??= crypto.randomUUID();
    const attempt = operation = {};
    let ack;
    try { ack = await fold.steer(draft.scope, targetRunId, draft.inputId, text); }
    catch { /* 未确认时保留原文和输入 ID。 */ }
    if (ack?.accepted) {
      draft.text = '';
      draft.inputId = null;
      draft.error = '';
      if (operation === attempt) attempt.notice = '已追加补充指令';
      if (draft === current) publish();
      return true;
    }
    if (operation === attempt) attempt.error = errors[ack?.error] || '当前轮次无法追加，已保留草稿。';
    if (draft === current) publish();
    return false;
  }

  async function send() {
    if (live?.phase === 'running' && canSteer()) return steer();
    if (!current || !canSend()) return;
    const draft = current;
    const requestId = draft.requestId ??= crypto.randomUUID();
    draft.sending = true;
    draft.error = '';
    publish();
    const text = draft.text;
    const images = draft.images?.length ? draft.images.map(({ name, mimeType, data }) => ({ name, mimeType, data })) : undefined;
    let base = revision;
    if (draft.create) {
      try {
        const scope = await draft.create(draft.owner, text.trim() ? text : (images?.[0]?.name ?? '图片对话'));
        if (disposed) return;
        attach(draft, scope);
        // Only a snapshot opens the registered scope. Never use another page's revision.
        const page = generation;
        const doc = await fold.snapshot(scope, -1);
        if (disposed) return;
        if (doc.error) throw new Error(doc.error);
        base = doc.revision;
        if (current === draft && generation === page) apply(doc);
      } catch {
        draft.sending = false;
        if (draft.create) draft.error = '新建话题未确认，草稿已保留。';
        else if (draft === current) readError = '无法读取，请重新打开。';
        if (draft === current) publish();
        return;
      }
    }
    let ack;
    try {
      ack = await (images
        ? fold.send(draft.scope, requestId, base, text, images)
        : fold.send(draft.scope, requestId, base, text));
    }
    catch { /* 未确认时保留请求 ID，供原文重试。 */ }
    // 即便改回原文，迟到的确认也不能清空新稿。
    if (draft.requestId === requestId) {
      if (ack?.runId) {
        draft.text = '';
        draft.images = [];
        draft.requestId = null;
      } else {
        draft.error = ack?.error ? errors[ack.error] || '未接收，草稿保留。' : '未收到确认，可用原文重试。';
      }
      if (draft === current) publish();
    }
    await refresh(draft);
    draft.sending = false;
    if (draft === current && !live) publish();
  }

  async function remove(runId, recall) {
    if (!current || disposed || !current.scope || revision < 0 || live || current.sending) return false;
    const draft = current;
    const attempt = operation = {};
    let res;
    try { res = await fold.remove(draft.scope, runId, revision); }
    catch { /* 未确认时只重读历史，不改草稿。 */ }
    if (!res?.ok) {
      if (operation === attempt) {
        attempt.error = errors[res?.error] || (recall ? '未能撤回该条消息。' : '未能删除该条消息。');
        publish();
      }
      await refresh(draft);
      return false;
    }
    if (recall) {
      if (!draft.text.trim()) draft.text = res.user ?? '';
      else if (res.user) draft.text = res.user + '\n' + draft.text;
      if (res.images?.length) {
        draft.images = Object.freeze([...res.images.map(Object.freeze), ...draft.images].slice(0, 8));
      }
      draft.requestId = null;
      draft.error = '';
    }
    await refresh(draft);
    if (recall && current === draft) publish();
    return true;
  }

  async function operate(op, phase) {
    if (live?.phase !== phase) return;
    // 操作反馈只属于当前页、当前 run 这一阶段的最后一次操作，不写入草稿。
    const attempt = operation = {};
    try { await fold[op](current.scope, live.runId); }
    catch {
      if (operation !== attempt) return;
      attempt.error = '操作未确认。';
      publish();
    }
    if (operation === attempt) return refresh(current);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    generation++;
    current = history = live = operation = null;
    drafts.clear();
    unsubscribe();
  }

  async function resend(text = '', nextImages) {
    if (!current || disposed) return;
    const normalized = Array.isArray(nextImages)
      ? nextImages.slice(0, 8).map(({ name, mimeType, data }) => Object.freeze({ name, mimeType, data }))
      : [];
    current.text = String(text ?? '');
    current.images = normalized;
    current.requestId = null;
    current.error = '';
    publish();
    if (canSend()) await send();
  }

  return { select, compose, edit, setImages, send, steer, resend, forget: key => drafts.delete(key),
    removeTurn: runId => remove(runId, false), recallTurn: runId => remove(runId, true),
    stop: () => operate('stop', 'running'), retry: () => operate('retry', 'unsaved'), dispose };
}
