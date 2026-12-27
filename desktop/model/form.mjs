const byId = id => document.getElementById(id);
const form = byId('setup');
const api = window.modelSetup;
document.addEventListener('keydown', event => {
  if (event.isComposing || form.inert || document.querySelector('select:open')) return;
  if (event.key === 'Escape' && (lookup || !catalog.hidden)) {
    event.preventDefault();
    dismissCatalog();
    discover.focus();
    return;
  }
  if (event.key === 'Escape' || ((event.ctrlKey || event.metaKey) && event.key === ',')) {
    event.preventDefault();
    api.close();
  }
});
const system = byId('system');
const key = byId('key');
const remember = byId('remember');
const rememberKey = byId('rememberKey');
const forgetKey = byId('forgetKey');
let savedKeys, temporary;
function showKey(address) {
  const stored = savedKeys.has(address);
  const local = temporary.has(address);
  key.required = !stored && !local;
  key.placeholder = local ? '本话题已授权 · 留空复用' : stored ? '本机已保存 · 留空复用' : '输入密钥 · 默认不保存';
  forgetKey.hidden = !stored;
  rememberKey.checked = remember.disabled = false;
  byId('keyLabel').textContent = rememberKey.disabled ? '系统加密不可用，仅本次使用' :
    stored ? (local ? '用本话题密钥替换本机已存密钥' : '用新密钥替换本机已存密钥') : '本机加密记住密钥和配置（重启可用）';
}
rememberKey.addEventListener('change', () => {
  remember.disabled = rememberKey.checked;
  if (rememberKey.checked) remember.checked = true;
});
forgetKey.addEventListener('click', async () => {
  const address = provider.value;
  if (!await run(() => api.forget(address))) return;
  savedKeys.delete(address);
  showKey(address);
  status.textContent = '本机密钥已删除，已有话题授权不变。';
});
const enteredKey = () => key.value || (key.required ? '' : null);
const suggestTitle = byId('suggestTitle');
const provider = byId('provider');
const baseUrl = byId('baseUrl');
const aliases = byId('aliases');
const referenceNames = byId('referenceNames');
const retrieval = byId('retrieval');
const searchReferences = byId('searchReferences');
const rows = byId('modelRows');
const effort = byId('reasoningEffort');
const error = byId('error');
const status = byId('status');

async function run(action) {
  dismissCatalog();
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

byId('folder').onclick = () => run(() => api.folder());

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

function insertModel(after, value = '') {
  const row = rows.firstElementChild.cloneNode(true);
  const input = row.querySelector('.model-id');
  input.removeAttribute('id');
  input.required = false;
  input.value = value;
  row.querySelector('input[type=radio]').checked = false;
  after.after(row);
  return row;
}

byId('addModel').addEventListener('click', () => {
  insertModel(rows.lastElementChild).querySelector('.model-id').focus();
});

rows.addEventListener('click', event => {
  if (!event.target.matches('.remove-model')) return;
  const row = event.target.parentElement;
  const next = row.nextElementSibling ?? row.previousElementSibling;
  if (!next) return;
  row.remove();
  const first = rows.querySelector('.model-id');
  first.id = 'modelId';
  first.required = true;
  if (!rows.querySelector(':checked')) rows.querySelector('input[type=radio]').checked = true;
  next.querySelector('.model-id').focus();
});

rows.addEventListener('paste', event => {
  if (!event.target.matches('.model-id')) return;
  const ids = event.clipboardData.getData('text/plain').trim().split(/[\s,，、;；]+/).filter(Boolean);
  if (ids.length < 2) return;
  event.preventDefault();
  event.target.value = ids[0];
  let row = event.target.parentElement;
  for (const id of ids.slice(1)) row = insertModel(row, id);
  row.querySelector('.model-id').focus();
});

const discover = byId('discover');
const catalog = byId('catalog');
const candidates = byId('candidates');
const filter = byId('modelFilter');
const adopt = byId('adopt');
let lookup;

function dismissCatalog() {
  if (lookup || !catalog.hidden) byId('apply').disabled = false;
  if (lookup) {
    lookup = undefined;
    void api.cancelDiscovery();
  }
  discover.textContent = '获取可用模型';
  discover.setAttribute('aria-expanded', 'false');
  catalog.hidden = true;
  candidates.replaceChildren();
  filter.value = '';
  rows.inert = byId('addModel').disabled = false;
}
for (const field of [baseUrl, key]) field.addEventListener('input', dismissCatalog);

function updateCount() {
  const n = candidates.querySelectorAll(':checked:enabled').length;
  adopt.disabled = !n;
  adopt.textContent = n ? `添加所选（${n}）` : '添加所选';
}
candidates.addEventListener('change', updateCount);
filter.addEventListener('input', () => {
  const query = filter.value.trim().toLowerCase();
  let matches = 0;
  for (const label of candidates.children) {
    label.hidden = !label.firstElementChild.value.toLowerCase().includes(query);
    if (!label.hidden) matches++;
  }
  byId('matchCount').textContent = matches ? `${matches} 个模型` : '未找到匹配模型';
  candidates.scrollTop = 0;
});
filter.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
});

discover.addEventListener('click', async () => {
  if (lookup || !catalog.hidden) return dismissCatalog();
  if (!baseUrl.reportValidity()) return;
  error.textContent = status.textContent = '';
  byId('apply').disabled = true;
  discover.textContent = '取消获取';
  const pending = lookup = api.discover(baseUrl.value.trim(), enteredKey());
  const result = await pending;
  if (lookup !== pending) return;
  lookup = undefined;
  if (result.error) {
    byId('apply').disabled = false;
    dismissCatalog();
    error.textContent = result.error;
    return;
  }
  const existing = new Set(Array.from(rows.querySelectorAll('.model-id'), node => node.value.trim()));
  const fragment = document.createDocumentFragment();
  for (const id of result.ids) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = id;
    const name = document.createElement('bdi');
    name.textContent = id;
    label.append(box, name);
    if (existing.has(id)) {
      box.checked = box.disabled = true;
      const note = document.createElement('small');
      note.textContent = '已添加';
      label.append(note);
    }
    fragment.append(label);
  }
  candidates.replaceChildren(fragment);
  byId('matchCount').textContent = `${result.ids.length} 个模型`;
  updateCount();
  rows.inert = byId('addModel').disabled = true;
  discover.textContent = '收起列表';
  discover.setAttribute('aria-expanded', 'true');
  catalog.hidden = false;
  filter.focus();
});

adopt.addEventListener('click', () => {
  const blanks = Array.from(rows.querySelectorAll('.model-id')).filter(input => !input.value.trim());
  let i = 0;
  for (const box of candidates.querySelectorAll(':checked:enabled')) {
    if (i < blanks.length) blanks[i++].value = box.value;
    else insertModel(rows.lastElementChild, box.value);
  }
  dismissCatalog();
  discover.focus();
});

let filesUrl;
async function resetFiles() {
  if (!await run(() => api.resetFiles())) return false;
  filesUrl = undefined;
  aliases.hidden = referenceNames.hidden = true;
  aliases.textContent = referenceNames.textContent = '';
  retrieval.checked = searchReferences.checked = false;
  retrieval.disabled = searchReferences.disabled = true;
  return true;
}

function showProvider(config) {
  rows.replaceChildren(rows.firstElementChild);
  form.reset();
  rows.querySelector('input[type=radio]').checked = true;
  provider.value = config?.baseUrl ?? '';
  showKey(provider.value);
  if (!config) return;
  baseUrl.value = config.baseUrl;
  byId('contextWindow').value = config.contextWindow;
  byId('temperature').value = config.temperature ?? '';
  effort.value = config.reasoningEffort ?? '';
  const [first, ...rest] = config.modelIds ?? [config.modelId];
  byId('modelId').value = first;
  for (const id of rest) {
    const row = insertModel(rows.lastElementChild, id);
    if (id === config.modelId) row.querySelector('input[type=radio]').checked = true;
  }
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
  const { config, active, agent, topic, providers, local } = data;
  savedKeys = new Set(data.savedKeys);
  temporary = new Set(data.temporary);
  rememberKey.disabled = !data.canSaveKey;
  byId('agent').textContent = agent;
  byId('topic').textContent = data.first ? `${topic}（授权后创建）` : topic;
  byId('titleOption').hidden = !data.first;
  if (data.first) byId('apply').textContent = '创建话题并授权';
  state.textContent = active ? '本话题有授权' : '离线';
  state.classList.toggle('active', active);
  byId('offline').hidden = !active;
  if (active) {
    // Never describe a pending picker preset as the recipient of an existing grant.
    const recipient = data.current;
    byId('sources').hidden = false;
    byId('recipient').textContent = recipient ? `当前授权：${recipient.modelId} · ${recipient.baseUrl}` :
      '以下权限仅针对当前授权，不针对下方待授权的模型。';
    showSources(data.sources);
  }
  const services = new Map();
  function listServices(shared, initial) {
    services.clear();
    provider.length = 1; // Keep “新增服务”.
    for (const item of shared) services.set(item.baseUrl, item);
    for (const item of local) services.set(item.baseUrl, item);
    if (initial) services.set(initial.baseUrl, initial);
    for (const address of services.keys()) provider.add(new Option(address, address));
  }
  listServices(providers, config);
  showProvider(config);
  rows.addEventListener('change', event => {
    if (!event.target.matches('input[type=radio]')) return;
    const id = event.target.closest('.model-row').querySelector('.model-id').value.trim();
    const item = data.variants.find(row => row.baseUrl === provider.value && row.modelId === id);
    if (!item) return;
    byId('contextWindow').value = item.contextWindow;
    byId('temperature').value = item.temperature ?? '';
    effort.value = item.reasoningEffort ?? '';
  });
  let selected = provider.value;
  provider.addEventListener('change', async () => {
    if (!await resetFiles()) {
      provider.value = selected;
      return;
    }
    selected = provider.value;
    showProvider(services.get(selected));
    (selected ? key : baseUrl).focus();
  });
  baseUrl.addEventListener('input', async () => {
    if (filesUrl !== undefined) {
      if (!await resetFiles()) {
        baseUrl.value = filesUrl;
        return;
      }
      baseUrl.focus();
    }
    key.value = system.value = '';
    remember.checked = suggestTitle.checked = false;
    const match = services.get(baseUrl.value.trim().replace(/\/$/, ''));
    selected = provider.value = match?.baseUrl ?? '';
    if (match) showProvider(match);
    else showKey('');
  });
  byId('clear').addEventListener('click', async () => {
    if (!await run(() => api.clear())) return;
    listServices([]);
    selected = provider.value = services.has(selected) ? selected : '';
    remember.checked = false;
    savedKeys.clear();
    showKey(selected);
    status.textContent = '已清除配置和密钥，话题授权不变。';
  });
  byId('fields').disabled = false;
  byId('apply').disabled = false;
}

// Direct value assignments do not fire input events.
function filesMatchAddress() {
  if (filesUrl === undefined || filesUrl === baseUrl.value) return true;
  baseUrl.value = filesUrl;
  error.textContent = '所选文件属于原服务，已恢复原地址。请先切换服务。';
  return false;
}

byId('files').addEventListener('click', async () => {
  if (!filesMatchAddress()) return;
  const result = await run(() => api.files());
  if (!result?.aliases.length) return;
  filesUrl = baseUrl.value;
  system.setRangeText(`{{${result.aliases[0]}}}`, system.selectionStart, system.selectionEnd, 'end');
  aliases.textContent = `按引用发送文件最新内容：${result.selected.join('、')}`;
  aliases.hidden = false;
  system.focus();
});

byId('references').addEventListener('click', async () => {
  if (!filesMatchAddress() || !baseUrl.reportValidity()) return;
  const address = baseUrl.value;
  const result = await run(() => api.references(address.trim()));
  if (!result?.aliases.length) return;
  filesUrl = address;
  referenceNames.textContent = `已选资料：${result.selected.join('、')}`;
  referenceNames.hidden = false;
  retrieval.disabled = searchReferences.disabled = false;
  retrieval.focus();
});

async function finish(action) {
  const result = await run(action);
  if (result?.ok === true) await api.close();
  else if (result) error.textContent = '操作未完成，请重试。';
}

// Only activating the button grants access; Enter in a credential field must not.
byId('apply').addEventListener('click', () => {
  if (!form.reportValidity() || !filesMatchAddress()) return;
  const ids = new Set();
  let selected;
  for (const row of rows.children) {
    const id = row.querySelector('.model-id').value.trim();
    if (!id) continue;
    ids.add(id);
    if (row.querySelector(':checked')) selected = id;
  }
  const modelIds = [...ids];
  const config = {
    baseUrl: baseUrl.value.trim(),
    modelId: selected ?? modelIds[0],
    contextWindow: byId('contextWindow').valueAsNumber,
  };
  if (modelIds.length > 1) config.modelIds = modelIds;
  if (effort.value) config.reasoningEffort = effort.value;
  const temperature = byId('temperature');
  if (temperature.value !== '') config.temperature = temperature.valueAsNumber;
  finish(() => {
    const secret = enteredKey();
    key.value = '';
    return api.apply({ config, key: secret, system: system.value, remember: remember.checked,
      rememberKey: rememberKey.checked, suggestTitle: suggestTitle.checked,
      retrieval: retrieval.checked, search: searchReferences.checked });
  });
});

byId('offline').addEventListener('click', () => finish(() => api.offline()));
byId('retry').addEventListener('click', init);
init();
