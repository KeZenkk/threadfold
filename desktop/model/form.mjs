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
const removeProviderBtn = byId('removeProvider');
let savedKeys, temporary;
const variantDrafts = new Map();
let activeVariantId = '';

function canonicalAddress(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'https:' && parsed.port === '443') ||
        (parsed.protocol === 'http:' && parsed.port === '80')) parsed.port = '';
    if (parsed.hostname === 'localhost') parsed.hostname = '127.0.0.1';
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

function showKey(address) {
  const stored = savedKeys.has(address);
  const local = temporary.has(address);
  key.required = !stored && !local;
  key.placeholder = local ? '本次会话已授权 · 留空复用' : stored ? '本机已保存 · 留空复用' : '输入密钥 · 默认仅本次会话通用';
  forgetKey.hidden = !stored && !local;
  removeProviderBtn.hidden = !address;
  rememberKey.checked = remember.disabled = false;
  byId('keyLabel').textContent = rememberKey.disabled ? '系统加密不可用，仅本次窗口通用' :
    stored ? (local ? '用当前会话密钥替换本机已存密钥' : '用新密钥替换本机已存密钥') : '本机加密记住密钥和配置（所有助手重启即用）';
}
rememberKey.addEventListener('change', () => {
  remember.disabled = rememberKey.checked;
  if (rememberKey.checked) remember.checked = true;
});
forgetKey.addEventListener('click', async () => {
  const address = provider.value || canonicalAddress(baseUrl.value);
  if (!address || !await run(() => api.forgetKey(address))) return;
  savedKeys.delete(address);
  temporary.delete(address);
  key.value = '';
  showKey(address);
  const data = await run(() => api.init());
  if (data && !data.active) {
    byId('sources').hidden = true;
    byId('state').textContent = data.defaultModel ? '全局默认：' + data.defaultModel.modelId : '离线';
    byId('state').classList.toggle('active', !!data.defaultModel);
  }
  status.textContent = '已忘记此服务的密钥，并撤销所有话题对此服务的授权。';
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
    diary ? (memory.allowSearch ? '自动召回和主动检索' : '仅自动召回') + ' · VCP · 127.0.0.1:' + memory.port + ' · ' + memory.name + '（' +
      (memory.unavailable ? '本轮已跳过' : memory.hits == null ? '尚未检索' : '命中 ' + memory.hits + ' 条') + '）'
      : memory && '每轮最多三行：' + memory.name + '（' + lines + '）'].filter(Boolean).join('；');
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

function currentCheckedModelId() {
  for (const row of rows.children) {
    if (row.querySelector('input[type=radio]')?.checked) {
      return row.querySelector('.model-id').value.trim();
    }
  }
  return '';
}

function captureActiveVariant() {
  const id = activeVariantId || currentCheckedModelId();
  if (!id) return;
  const cw = byId('contextWindow').valueAsNumber;
  const temp = byId('temperature').value;
  const eff = effort.value;
  const draft = { contextWindow: Number.isFinite(cw) && cw > 0 ? cw : 32768 };
  if (temp !== '' && Number.isFinite(Number(temp))) draft.temperature = Number(temp);
  if (eff) draft.reasoningEffort = eff;
  variantDrafts.set(id, draft);
}

function applyVariantToInputs(id, fallbackConfig) {
  activeVariantId = id;
  const item = variantDrafts.get(id) ?? fallbackConfig;
  byId('contextWindow').value = item?.contextWindow ?? 32768;
  byId('temperature').value = item?.temperature ?? '';
  effort.value = item?.reasoningEffort ?? '';
}

function showProvider(config, allVariants = []) {
  const preservedSystem = system.value;
  rows.replaceChildren(rows.firstElementChild);
  form.reset();
  system.value = preservedSystem;
  rows.querySelector('input[type=radio]').checked = true;
  provider.value = config?.baseUrl ?? '';
  variantDrafts.clear();
  activeVariantId = '';
  showKey(provider.value);
  if (!config) return;
  for (const v of allVariants) {
    if (v.baseUrl === config.baseUrl) {
      const draft = { contextWindow: v.contextWindow };
      if (v.temperature !== undefined) draft.temperature = v.temperature;
      if (v.reasoningEffort !== undefined) draft.reasoningEffort = v.reasoningEffort;
      variantDrafts.set(v.modelId, draft);
    }
  }
  {
    const draft = { contextWindow: config.contextWindow };
    if (config.temperature !== undefined) draft.temperature = config.temperature;
    if (config.reasoningEffort !== undefined) draft.reasoningEffort = config.reasoningEffort;
    variantDrafts.set(config.modelId, draft);
  }
  baseUrl.value = config.baseUrl;
  const [first, ...rest] = config.modelIds ?? [config.modelId];
  byId('modelId').value = first;
  for (const id of rest) {
    const row = insertModel(rows.lastElementChild, id);
    if (id === config.modelId) row.querySelector('input[type=radio]').checked = true;
  }
  applyVariantToInputs(config.modelId, config);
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
  const { config, active, agent, topic, providers, local, hasAgent = true, defaultModel } = data;
  savedKeys = new Set(data.savedKeys);
  temporary = new Set(data.temporary);
  rememberKey.disabled = !data.canSaveKey;
  byId('agent').textContent = agent;
  byId('topic').textContent = data.first ? `${topic}（发送首条消息时创建）` : topic;
  byId('folder').hidden = !hasAgent;
  byId('topicExtras').hidden = !hasAgent;
  byId('titleOption').hidden = !data.first;
  byId('apply').textContent = '保存并启用';
  const readyGlobal = Boolean(active || defaultModel);
  state.textContent = active ? '本话题已启用' : defaultModel ? `全局默认：${defaultModel.modelId}` : '离线';
  state.classList.toggle('active', readyGlobal);
  byId('offline').hidden = !readyGlobal;
  const canAuthorizeSources = Boolean((active || (!data.explicitOffline && defaultModel)) && hasAgent && !data.first);
  if (canAuthorizeSources) {
    const recipient = data.current ?? config;
    byId('sources').hidden = false;
    byId('recipient').textContent = recipient ? `当前话题服务：${recipient.modelId} · ${recipient.baseUrl}` :
      '以下文件快照权限仅针对当前话题，不会跨助手共享。';
    showSources(data.sources);
  } else {
    byId('sources').hidden = true;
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
  showProvider(config, data.variants);
  for (const paramInput of [byId('contextWindow'), byId('temperature'), effort]) {
    paramInput.addEventListener('change', captureActiveVariant);
  }
  rows.addEventListener('input', event => {
    if (!event.target.matches('.model-id')) return;
    const row = event.target.closest('.model-row');
    if (row?.querySelector('input[type=radio]')?.checked) {
      activeVariantId = event.target.value.trim();
    }
  });
  rows.addEventListener('change', event => {
    if (!event.target.matches('input[type=radio]')) return;
    captureActiveVariant();
    const id = event.target.closest('.model-row').querySelector('.model-id').value.trim();
    const savedItem = data.variants.find(row => row.baseUrl === provider.value && row.modelId === id);
    const svc = services.get(provider.value);
    const fallback = svc?.modelId === id ? svc : { contextWindow: svc?.contextWindow ?? 32768 };
    applyVariantToInputs(id, savedItem ?? fallback);
  });
  let selected = provider.value;
  provider.addEventListener('change', async () => {
    if (!await resetFiles()) {
      provider.value = selected;
      return;
    }
    selected = provider.value;
    showProvider(services.get(selected), data.variants);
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
    key.value = '';
    remember.checked = suggestTitle.checked = false;
    const match = services.get(canonicalAddress(baseUrl.value));
    selected = provider.value = match?.baseUrl ?? '';
    if (match) showProvider(match, data.variants);
    else {
      removeProviderBtn.hidden = true;
      showKey('');
    }
  });
  removeProviderBtn.addEventListener('click', async () => {
    const address = provider.value || canonicalAddress(baseUrl.value);
    if (!address) return;
    if (!await run(() => api.removeProvider(address))) return;
    services.delete(address);
    savedKeys.delete(address);
    temporary.delete(address);
    listServices([...services.values()]);
    const nextConfig = services.values().next().value ?? null;
    selected = provider.value = nextConfig?.baseUrl ?? '';
    showProvider(nextConfig, data.variants);
    status.textContent = '已删除该服务配置与密钥。';
  });
  let clearArmed = false;
  let clearTimer;
  const clearBtn = byId('clear');
  function disarmClear() {
    clearArmed = false;
    clearTimeout(clearTimer);
    clearBtn.textContent = '清除全部配置和密钥';
  }
  clearBtn.addEventListener('click', async () => {
    if (!clearArmed) {
      clearArmed = true;
      clearBtn.textContent = '确认清除全部？再点一次执行';
      clearTimer = setTimeout(disarmClear, 4000);
      return;
    }
    disarmClear();
    if (!await run(() => api.clear())) return;
    listServices([]);
    selected = provider.value = '';
    remember.checked = false;
    savedKeys.clear();
    temporary.clear();
    showProvider(null);
    state.textContent = '离线';
    state.classList.remove('active');
    byId('offline').hidden = true;
    status.textContent = '已清除全部服务配置、密钥及在线状态。';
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
  captureActiveVariant();
  const ids = new Set();
  let selected;
  for (const row of rows.children) {
    const id = row.querySelector('.model-id').value.trim();
    if (!id) continue;
    ids.add(id);
    if (row.querySelector(':checked')) selected = id;
  }
  const modelIds = [...ids];
  const chosenId = selected ?? modelIds[0];
  const address = baseUrl.value.trim();
  const config = {
    baseUrl: address,
    modelId: chosenId,
    contextWindow: byId('contextWindow').valueAsNumber,
  };
  if (modelIds.length > 1) config.modelIds = modelIds;
  if (effort.value) config.reasoningEffort = effort.value;
  const temperature = byId('temperature');
  if (temperature.value !== '') config.temperature = temperature.valueAsNumber;
  const models = modelIds
    .filter(id => id !== chosenId)
    .map(id => {
      const draft = variantDrafts.get(id);
      const item = {
        baseUrl: address,
        modelId: id,
        contextWindow: draft?.contextWindow ?? config.contextWindow,
      };
      if (draft?.temperature !== undefined) item.temperature = draft.temperature;
      else if (config.temperature !== undefined && !draft) item.temperature = config.temperature;
      if (draft?.reasoningEffort) item.reasoningEffort = draft.reasoningEffort;
      return item;
    });
  const secret = enteredKey();
  key.value = '';
  finish(() => api.apply({
    config,
    ...(models.length ? { models } : {}),
    key: secret,
    system: system.value,
    remember: remember.checked,
    rememberKey: rememberKey.checked,
    suggestTitle: suggestTitle.checked,
    retrieval: retrieval.checked,
    search: searchReferences.checked,
  }));
});

byId('offline').addEventListener('click', () => finish(() => api.offline()));
byId('retry').addEventListener('click', init);

const braveForm = byId('braveForm');
const braveKeyInput = byId('braveKey');
const bravePersist = byId('bravePersist');
const forgetBraveKey = byId('forgetBraveKey');
const braveVaultState = byId('braveVaultState');
const braveLabels = { encrypted: '· 已加密保存', session: '· 本窗口已就绪', env: '· 环境变量已就绪', none: '' };
function showBraveState(res) {
  if (!res || res.error) return;
  braveVaultState.textContent = braveLabels[res.source] ?? '';
  bravePersist.disabled = !res.encryptionAvailable;
  if (bravePersist.disabled) bravePersist.checked = false;
  forgetBraveKey.hidden = res.source !== 'encrypted' && res.source !== 'session';
}
braveForm?.addEventListener('submit', async event => {
  event.preventDefault();
  const secret = braveKeyInput.value;
  braveKeyInput.value = '';
  const res = await run(() => api.setBraveKey(secret, bravePersist.checked));
  if (res?.ok) {
    showBraveState(res);
    status.textContent = '已保存联网搜索密钥。';
  }
});
forgetBraveKey?.addEventListener('click', async () => {
  const res = await run(() => api.clearBraveKey());
  if (res) {
    showBraveState(res);
    status.textContent = '已清除本机联网搜索密钥。';
  }
});
void api.braveStatus?.().then(showBraveState);

init();
