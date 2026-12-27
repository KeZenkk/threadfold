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
  const diary = memory?.port != null;
  byId('recallAccess').textContent = diary ? '撤销 VCP 日记' : memory ? '撤销关键词记忆' : '授权关键词记忆';
  byId('diarySettings').hidden = !!memory;
  if (memory) {
    byId('vcp').reset();
    byId('diarySettings').open = false;
  }
  const hits = memory?.lines;
  const lines = hits == null ? '尚未检索' : hits.length ? `第 ${hits.join('、')} 行` : '未命中';
  byId('sourceInfo').textContent = [tools && `工具可读取全文：${tools}`,
    diary ? 'VCP · 127.0.0.1:' + memory.port + ' · ' + memory.name + '（' +
      (memory.unavailable ? '本轮已跳过' : memory.hits == null ? '尚未检索' : '命中 ' + memory.hits + ' 条') + '）'
      : memory && '每轮最多三行：' + memory.name + '（' + lines + '）'].filter(Boolean).join('；');
  byId('noteAccess').onclick = () => updateSource(() => api.note(!tools));
  byId('recallAccess').onclick = () => updateSource(() => api.recall(!memory));
}

async function updateSource(action) {
  const result = await run(action);
  if (result) showSources(result.sources);
}

byId('vcp').onsubmit = event => {
  event.preventDefault();
  const secret = byId('diaryToken').value;
  byId('diaryToken').value = '';
  updateSource(() => api.vcp(byId('diaryPort').valueAsNumber, byId('diaryName').value.trim(), secret));
};
byId('forget').onclick = async () => {
  const result = await run(() => api.forget());
  if (!result?.isolated) return;
  byId('vcp').reset();
  showSources(result.sources);
  status.textContent = '已隔离旧上下文，保留本地聊天记录。';
};

const address = byId('baseUrl');
const model = byId('modelId');
const saved = byId('saved');
const search = byId('filter');
const candidates = byId('candidates');
const extras = new Set();
let profiles = [], discovered = [];

function parameters(config) {
  for (const id of ['contextWindow', 'temperature']) {
    const input = byId(id);
    input.value = config?.[id] ?? input.defaultValue;
  }
}
function known() {
  const url = address.value.trim().replace(/\/$/, '');
  return profiles.filter(item => item.baseUrl === url);
}
function display() {
  const primary = model.value.trim();
  const ids = new Set([...known().map(item => item.modelId), ...discovered]);
  byId('catalog').hidden = !ids.size;
  const match = search.value.trim().toLowerCase();
  const list = document.createDocumentFragment();
  for (const id of ids) {
    if (!id.toLowerCase().includes(match)) continue;
    const row = document.createElement('div');
    const include = document.createElement('input');
    include.type = 'checkbox';
    include.ariaLabel = `加入快切：${id}`;
    include.checked = id === primary || extras.has(id);
    include.disabled = id === primary;
    include.onchange = () => {
      if (!include.checked) extras.delete(id);
      else if (extras.size < 128) extras.add(id);
      else { include.checked = false; error.textContent = '最多额外选择 128 个模型。'; }
    };
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'link';
    pick.textContent = id;
    pick.ariaPressed = String(id === primary);
    pick.onclick = () => {
      model.value = id;
      parameters(known().find(item => item.modelId === id));
      display();
      model.focus();
    };
    row.append(include, pick);
    list.append(row);
  }
  candidates.replaceChildren(list.childElementCount ? list : '无匹配模型');
}
function clearCandidates() {
  extras.clear();
  discovered = [];
  search.value = '';
  status.textContent = '';
  display();
}
function loadProfile(config) {
  address.value = config?.baseUrl ?? '';
  model.value = config?.modelId ?? '';
  key.value = '';
  parameters(config);
  clearCandidates();
}
function listSaved(items, config) {
  profiles = items;
  byId('savedRow').hidden = !items.length;
  byId('clear').hidden = !items.length;
  saved.replaceChildren(new Option('新建连接', ''));
  items.forEach((item, index) => {
    const option = new Option(`${item.modelId} · ${item.baseUrl}`, String(index));
    saved.add(option);
    if (item.baseUrl === config?.baseUrl && item.modelId === config.modelId) option.selected = true;
  });
}
saved.onchange = () => loadProfile(profiles[saved.value]);
address.oninput = () => {
  key.value = '';
  saved.value = '';
  clearCandidates();
};
key.oninput = () => { if (discovered.length) clearCandidates(); };
search.oninput = display;
search.onkeydown = event => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  candidates.querySelector('button')?.click();
};
model.oninput = display;
form.addEventListener('invalid', event => {
  if (event.target.closest('details')) byId('advanced').open = true;
}, true);
byId('discover').onclick = async () => {
  if (!address.reportValidity() || !key.reportValidity()) return;
  const result = await run(() => api.discover(address.value.trim(), key.value));
  if (!result) return;
  discovered = result.ids;
  const valid = new Set([...discovered, ...known().map(item => item.modelId)]);
  for (const id of extras) if (!valid.has(id)) extras.delete(id);
  search.value = '';
  display();
  status.textContent = `已获取 ${discovered.length} 个模型`;
  search.focus();
};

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
  listSaved(data.saved, config);
  loadProfile(config);
  byId('fields').disabled = false;
  byId('apply').disabled = false;
}

byId('folder').onclick = () => run(() => api.folder());

byId('clear').addEventListener('click', async () => {
  if (await run(() => api.clear())) {
    remember.checked = false;
    listSaved([]);
    clearCandidates();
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
  };
  const temperature = byId('temperature');
  if (temperature.value !== '') config.temperature = temperature.valueAsNumber;
  finish(() => {
    const secret = key.value;
    key.value = '';
    const ids = [...extras].filter(id => id !== config.modelId);
    return api.apply({ config, key: secret, remember: remember.checked, ids });
  });
});

byId('offline').addEventListener('click', () => finish(() => api.offline()));
byId('retry').addEventListener('click', init);
init();
