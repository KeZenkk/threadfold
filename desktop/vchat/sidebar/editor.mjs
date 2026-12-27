const errors = {
  INVALID: '请填写 1–128 个字符的名称。', FULL: '目录已满。',
  STORAGE: '目录保存失败，请检查磁盘。', BUSY: '目录正在保存，请稍后再试。',
  FORBIDDEN: '该项不属于当前助手。', CLOSED: '窗口正在关闭。',
};

export function mountEditor(api, selection, apply, signal, onRemoved) {
  const get = id => document.getElementById(id);
  const dialog = get('directoryEditor');
  const title = get('entryTitle');
  const name = get('entryName');
  const hint = get('directoryConfirmHint');
  const error = get('directoryError');
  const save = get('saveEntry');
  const cancel = get('cancelEntry');
  let submit, mode = 'edit', writing = false;
  const actions = {
    createAgent: (_, value) => api.createAgent(value),
    renameAgent: ({ agent }, value) => api.renameAgent(agent.id, value),
    renameTopic: ({ agent, topic }, value) => api.renameTopic(agent.id, topic.id, value),
  };
  for (const [op, command] of Object.entries(actions)) {
    const button = get(op);
    button.addEventListener('click', () => {
      if (dialog.open || writing) return;
      const target = selection();
      if (op !== 'createAgent' && !(op === 'renameAgent' ? target.agent : target.topic)) return;
      mode = 'edit';
      delete dialog.dataset.mode;
      submit = value => command(target, value);
      title.textContent = button.ariaLabel;
      name.hidden = false;
      if (hint) hint.hidden = true;
      save.textContent = '保存';
      name.value = op === 'renameAgent' ? target.agent.name : op === 'renameTopic' ? target.topic.name : '';
      error.textContent = '';
      dialog.showModal();
      name.select();
    }, { signal });
  }
  const removals = {
    deleteAgent: {
      button: get('deleteAgent'),
      heading: '删除助手',
      describe: ({ agent }) => `确定删除助手「${agent.name}」及其名下全部话题记录？此操作不可撤销。`,
      run: ({ agent }) => api.deleteAgent(agent.id),
    },
    deleteTopic: {
      button: get('deleteTopic'),
      heading: '删除话题',
      describe: ({ topic }) => `确定删除话题「${topic.name}」及其本地聊天记录？此操作不可撤销。`,
      run: ({ agent, topic }) => api.deleteTopic(agent.id, topic.id),
    },
  };
  for (const [op, spec] of Object.entries(removals)) {
    if (!spec.button) continue;
    spec.button.addEventListener('click', () => {
      if (dialog.open || writing) return;
      const target = selection();
      if (op === 'deleteTopic' && !target.topic && target.hasDraft) {
        onRemoved?.({ draftOnly: true });
        return;
      }
      if (op === 'deleteAgent' ? !target.agent : !target.topic) return;
      mode = 'delete';
      dialog.dataset.mode = 'delete';
      submit = () => spec.run(target);
      title.textContent = spec.heading;
      name.hidden = true;
      if (hint) {
        hint.hidden = false;
        hint.textContent = spec.describe(target);
      }
      save.textContent = '删除';
      error.textContent = '';
      dialog.showModal();
      save.focus();
    }, { signal });
  }
  signal.addEventListener('abort', () => dialog.close(), { once: true });
  dialog.addEventListener('cancel', e => { if (writing) e.preventDefault(); }, { signal });
  cancel.addEventListener('click', () => dialog.close(), { signal });
  name.addEventListener('keydown', e => {
    if (mode === 'edit' && e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!e.repeat) save.click();
    }
  }, { signal });
  save.addEventListener('click', async () => {
    if (!dialog.open || writing) return;
    let value = '';
    if (mode === 'edit') {
      value = name.value.trim();
      if (!value) { error.textContent = '请填写名称。'; name.focus(); return; }
    }
    writing = save.disabled = cancel.disabled = name.disabled = true;
    error.textContent = '';
    let result;
    try { result = await (mode === 'delete' ? submit() : submit(value)); }
    catch { error.textContent = '没有收到确认，请重新打开目录核对。'; }
    finally { writing = save.disabled = cancel.disabled = name.disabled = false; }
    if (signal.aborted || !result) return;
    if (result.error) {
      error.textContent = errors[result.error] || '操作未完成，请核对目录。';
      if (mode === 'edit') name.focus();
      return;
    }
    dialog.close();
    if (mode === 'delete') onRemoved?.(result);
    else apply(result);
  }, { signal });
}
