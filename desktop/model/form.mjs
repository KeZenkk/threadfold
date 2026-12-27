const byId = id => document.getElementById(id);
const form = byId('setup');
const api = window.modelSetup;
document.addEventListener('keydown', event => {
  if (event.isComposing || form.inert) return;
  if (event.key === 'Escape' || ((event.ctrlKey || event.metaKey) && event.key === ',')) {
    event.preventDefault();
    api.close();
  }
});
const system = byId('system');
const key = byId('key');
const remember = byId('remember');
const error = byId('error');
const status = byId('status');

async function run(action) {
  form.inert = true;
  error.textContent = '';
  status.textContent = '';
  try {
    const result = await action();
    if (!result.error) return result;
    error.textContent = result.error;
  } catch {
    error.textContent = '操作未完成，请重试。';
  } finally {
    form.inert = false;
  }
}

function showSources({ tools, memory }) {
  byId('noteAccess').textContent = tools ? '撤销全文工具' : '授权全文工具';
  byId('recallAccess').textContent = memory ? '撤销关键词记忆' : '授权关键词记忆';
  const hits = memory?.lines;
  const lines = hits == null ? '尚未检索' : hits.length ? `第 ${hits.join('、')} 行` : '未命中';
  byId('sourceInfo').textContent = [tools && `工具可读取全文：${tools}`,
    memory && `每轮最多三行：${memory.name}（${lines}）`].filter(Boolean).join('；');
  byId('noteAccess').onclick = () => updateSource(() => api.note(!tools));
  byId('recallAccess').onclick = () => updateSource(() => api.recall(!memory));
}

async function updateSource(action) {
  const result = await run(action);
  if (result) showSources(result.sources);
}

async function init() {
  const data = await run(() => api.init());
  byId('retry').hidden = !!data;
  byId('apply').hidden = !data;
  const state = byId('state');
  if (!data) {
    state.textContent = '读取失败';
    return;
  }
  const { config, active, agent, topic } = data;
  byId('agent').textContent = agent;
  byId('topic').textContent = topic;
  state.textContent = active ? '已授权' : '离线';
  state.classList.toggle('active', active);
  byId('offline').hidden = !active;
  if (active) {
    byId('sources').hidden = false;
    byId('recipient').textContent = `当前授权：${config.modelId} · ${config.baseUrl}`;
    showSources(data.sources);
  }
  if (config) {
    byId('baseUrl').value = config.baseUrl;
    byId('modelId').value = config.modelId;
    byId('contextWindow').value = config.contextWindow;
    byId('maxTokens').value = config.maxTokens;
    byId('temperature').value = config.temperature ?? '';
  }
  byId('fields').disabled = false;
  byId('apply').disabled = false;
}

byId('files').addEventListener('click', async () => {
  const result = await run(() => api.files());
  if (!result?.aliases.length) return;
  const { aliases } = result;
  system.setRangeText(`{{${aliases[0]}}}`, system.selectionStart, system.selectionEnd, 'end');
  const list = byId('aliases');
  list.textContent = `文件别名：${aliases.join('、')}`;
  list.hidden = false;
  system.focus();
});

byId('clear').addEventListener('click', async () => {
  if (await run(() => api.clear())) {
    remember.checked = false;
    status.textContent = '已清除记住的配置，当前授权不变。';
  }
});

async function finish(action) {
  const result = await run(action);
  if (result?.ok === true) await api.close();
  else if (result) error.textContent = '操作未完成，请重试。';
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const config = {
    baseUrl: byId('baseUrl').value.trim(),
    modelId: byId('modelId').value.trim(),
    contextWindow: byId('contextWindow').valueAsNumber,
    maxTokens: byId('maxTokens').valueAsNumber,
  };
  const temperature = byId('temperature');
  if (temperature.value !== '') config.temperature = temperature.valueAsNumber;
  finish(() => {
    const secret = key.value;
    key.value = '';
    return api.apply({ config, key: secret, system: system.value, remember: remember.checked });
  });
});

byId('offline').addEventListener('click', () => finish(() => api.offline()));
byId('retry').addEventListener('click', init);
init();
