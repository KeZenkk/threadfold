import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelConfigs } from './model-catalog.mjs';
import { createTopicModel } from './topic-model.mjs';
import { topicTitle } from './vchat/registered.mjs';
import { createVcpMemory } from '../runtime/vcp-memory.mjs';
import { fromMainFrame as trusted } from '../runtime/ipc.cjs';
import { createModelProfile, discoverModels, normalizeBaseUrl } from '../runtime/model-profile.mjs';
import { modelKeys } from './model-keys.mjs';
import { urlFetch } from './url-fetch.mjs';
import { webSearch } from './web-search.mjs';
import { agentFiles } from '../runtime/prompt/agent.mjs';
import { approveNote } from './note-tool.mjs';
import { openProfileStore } from '../runtime/profile-store.mjs';
import { openVcpResources } from '../runtime/adapters/vcp-resources.mjs';
import { createLocalContext } from '../runtime/local-retrieval.mjs';

const page = new URL('./model/index.html', import.meta.url).href;
const preload = fileURLToPath(new URL('./model/preload.cjs', import.meta.url));
const denied = { error: '请求未获授权。' };
const BRAVE_SLOT = 'https://api.search.brave.com/v1';

// Only fixed copy and a numeric HTTP status may cross the setup boundary.
function discoveryMessage(error) {
  switch (error.message) {
    case 'INVALID_PROFILE': case 'DISCOVERY_ADDRESS': return '地址无效，未发送请求。请用 HTTPS 或 http://localhost:端口/v1，路径须为 /v1。';
    case 'DISCOVERY_KEY': return '密钥格式无效，未发送请求。请检查空格或换行。';
    case 'DISCOVERY_HTTP_401': return '认证失败（401），请检查此服务的 API 密钥。';
    case 'DISCOVERY_HTTP_403': return '服务拒绝访问模型列表（403），请检查权限。';
    case 'DISCOVERY_HTTP_404': return '未找到 /v1/models（404），请检查服务地址或手填模型 ID。';
    case 'DISCOVERY_SIZE': return '模型列表超过 1 MiB，请手填模型 ID。';
    case 'DISCOVERY_FORMAT': return '服务未返回标准模型列表，请核对接口或手填模型 ID。';
    case 'DISCOVERY_EMPTY': return '列表中没有可用的模型 ID，请检查模型权限或手填。';
  }
  const status = /^DISCOVERY_HTTP_(\d{3})$/.exec(error.message)?.[1];
  if (status) return `获取模型失败（HTTP ${status}），请检查服务状态。`;
  if (error.name === 'TimeoutError') return '获取模型超时（8 秒），请稍后重试。';
  return '无法完成连接，请检查服务、端口及网络。此处不跟随重定向。';
}

// Both uses share one native selection boundary, including its root and alias limits.
function selectedFiles(previous, paths) {
  const root = previous?.root ?? dirname(dirname(paths[0]));
  const files = Object.assign(Object.create(null), previous?.files);
  const aliases = [];
  for (const path of paths) {
    const folder = dirname(path);
    const name = basename(path, '.txt');
    const relative = `${basename(folder)}/${basename(path)}`;
    if (dirname(folder) !== root || (Object.hasOwn(files, name) && files[name] !== relative)) {
      throw new Error('INVALID_RESOURCES');
    }
    files[name] = relative;
    aliases.push(name);
  }
  return { root, files, aliases, templates: previous?.templates ?? new Set(),
    references: previous?.references ?? new Set() };
}

const isTextOrNonEmpty = s => typeof s === 'string' && /\S/.test(s);

export function modelBridge({ ipcMain, WebContentsView, dialog, shell, bindZoom, safeStorage,
  getPreferences, onPreferenceChange }, win, url, root, registry, topics, modelRoot = root) {
  // A separate credential store must never redirect role reads outside the topic data root.
  const filesFor = id => agentFiles(root, id, () => registry.listAgents().find(row => row.id === id).name);
  const keys = modelKeys(modelRoot, safeStorage);
  const wc = win.webContents;
  const entries = new Map();
  let sessionBraveKey = null, bravePersisted = false, braveLoadPromise = null;
  function readPolicy() {
    if (!getPreferences && !sessionBraveKey) return null;
    const prefs = getPreferences?.() ?? {};
    return {
      executionMode: prefs['threadfold.harness.executionMode'] ?? 'chat',
      maxContinuations: prefs['threadfold.harness.maxContinuations'] ?? '3',
      steerMode: prefs['threadfold.harness.steerMode'] ?? 'coalesce',
      safeFold: prefs['threadfold.harness.safeFold'] ?? 'off',
      foldThreshold: prefs['threadfold.harness.foldThreshold'] ?? '70',
      inkHandoff: prefs['threadfold.harness.inkHandoff'] ?? 'off',
      inkBudgetKb: prefs['threadfold.harness.inkBudgetKb'] ?? '16',
      abilityLoading: prefs['threadfold.harness.abilityLoading'] ?? 'on-demand',
      urlFetch: prefs['threadfold.harness.urlFetch'] ?? 'off',
    };
  }
  function reconfigureAll() {
    for (const { model } of entries.values()) model.reconfigure();
  }
  const unsubscribe = onPreferenceChange?.(reconfigureAll);
  function ensureBraveLoaded() {
    return braveLoadPromise ??= keys.load(BRAVE_SLOT).then(key => {
      sessionBraveKey = key;
      bravePersisted = true;
      reconfigureAll();
    }).catch(() => {});
  }
  if (keys.available()) void ensureBraveLoaded();
  function webToolsStatus() {
    const env = process.env.THREADFOLD_BRAVE_SEARCH_KEY;
    return { braveConfigured: Boolean(sessionBraveKey || env),
      source: sessionBraveKey ? (bravePersisted ? 'encrypted' : 'session') : (env ? 'env' : 'none'),
      encryptionAvailable: Boolean(keys.available()) };
  }
  // Serialize edits with the initial disk read so a late load cannot undo a clear.
  function updateBraveKey(key, persist) {
    const update = ensureBraveLoaded().then(async () => {
      if (persist && keys.available()) {
        await keys.save(BRAVE_SLOT, key);
        bravePersisted = true;
      } else {
        if (key === null) sessionBraveKey = null;
        bravePersisted = false;
        await keys.forget(BRAVE_SLOT).catch(() => {});
      }
      sessionBraveKey = key;
      reconfigureAll();
      if (!wc.isDestroyed() && wc.getURL() === url) wc.send('fold:web-tools-updated', webToolsStatus());
    });
    braveLoadPromise = update.catch(() => {});
    return update;
  }
  ipcMain.handle('fold:web-tools', async (event, req) => {
    if (!trusted(event, wc, url)) return denied;
    switch (req?.op) {
      case 'status':
        await ensureBraveLoaded();
        return webToolsStatus();
      case 'clearBraveKey':
        await updateBraveKey(null, false);
        return webToolsStatus();
      default: return denied;
    }
  });
  const windowConfigs = new Map();
  const sessionKeys = new Map();
  let setup, storage, lookup, remembered, globalChoice;
  let resetEpoch = new AbortController();
  const leases = new Map(), unavailable = new Set();
  function lease(address) {
    if (!leases.has(address)) leases.set(address, new AbortController());
    return leases.get(address).signal;
  }
  function invalidate(address) {
    leases.get(address)?.abort();
    leases.delete(address);
    sessionKeys.delete(address);
    if (globalChoice?.provider === address) globalChoice = false;
    revokeProviderEverywhere(address);
  }
  function invalidateAll() {
    resetEpoch.abort();
    resetEpoch = new AbortController();
    for (const controller of leases.values()) controller.abort();
    leases.clear();
  }
  async function forgetKey(address) {
    unavailable.add(address);
    invalidate(address);
    try {
      await keys.forget(address);
      unavailable.delete(address);
    } finally { await broadcastGlobal(); }
  }
  function cancelLookup() {
    lookup?.abort();
    lookup = undefined;
  }
  const settings = () => storage ??= openProfileStore(modelRoot);
  async function publicProviders() {
    const saved = await (remembered ??= settings().then(store => store.list()).catch(error => {
      remembered = storage = undefined;
      throw error;
    }));
    const providers = Array.from(windowConfigs.values()).reverse();
    for (const config of saved) if (!windowConfigs.has(config.baseUrl)) providers.push(config);
    return providers;
  }
  async function resolveKey(address, key) {
    if (key !== null) return key;
    const normalized = normalizeBaseUrl(address);
    if (sessionKeys.has(normalized)) return sessionKeys.get(normalized);
    if (unavailable.has(normalized)) throw new Error('KEY_UNAVAILABLE');
    return keys.load(normalized);
  }
  async function catalogSnapshot() {
    const epoch = resetEpoch.signal;
    const providers = await publicProviders();
    const store = await settings();
    const saved = await store.load();
    const savedKeyList = await keys.list(providers);
    epoch.throwIfAborted();
    const savedKeys = new Set(savedKeyList.filter(address => !unavailable.has(address)));
    const items = providers.map(item => {
      const map = modelConfigs(item, saved);
      const modelIds = [...map.keys()];
      const efforts = modelIds.map(id => map.get(id)?.reasoningEffort ?? null);
      const ready = sessionKeys.has(item.baseUrl) || savedKeys.has(item.baseUrl);
      return { ...item, modelIds, efforts, ready };
    });
    if (globalChoice !== false) {
      const current = globalChoice && items.find(p => p.baseUrl === globalChoice.provider && p.ready);
      if (!current || !current.modelIds.includes(globalChoice.modelId)) {
        const first = items.find(p => p.ready);
        globalChoice = first
          ? { provider: first.baseUrl, modelId: first.modelId, reasoningEffort: first.reasoningEffort ?? null }
          : null;
      }
    }
    return {
      providers: items,
      saved,
      savedKeys,
      defaultModel: globalChoice || null,
      globalOffline: globalChoice === false,
      epoch,
    };
  }
  function sendMode(payload) {
    if (!wc.isDestroyed() && wc.getURL() === url) wc.send('fold:mode', payload);
  }
  async function broadcastGlobal() {
    try {
      const snap = await catalogSnapshot();
      sendMode({ global: true, providers: snap.providers, defaultModel: snap.defaultModel, globalOffline: snap.globalOffline });
      return snap;
    } catch {
      return null;
    }
  }
  function cleanVariantConfig(source, choice, modelIds) {
    const nextConfig = {
      baseUrl: source.baseUrl,
      modelId: choice.modelId,
      contextWindow: source.contextWindow,
    };
    if (source.temperature !== undefined) nextConfig.temperature = source.temperature;
    if (modelIds?.length > 1) nextConfig.modelIds = modelIds;
    if (choice.reasoningEffort != null) nextConfig.reasoningEffort = choice.reasoningEffort;
    return nextConfig;
  }
  async function activateEntryFromCatalog(entry, choice, snap, caller = snap.epoch) {
    if (!entry || !choice || caller.aborted || snap.epoch.aborted || entries.get(entry.scope) !== entry) return false;
    const ticket = lease(choice.provider);
    if (entry.model.hasGrant(choice.provider)) {
      const ok = entry.model.select(choice);
      if (ok) entry.explicitOffline = false;
      return ok;
    }
    const service = snap.providers.find(p => p.baseUrl === choice.provider && p.ready);
    if (!service) return false;
    const variants = modelConfigs(service, snap.saved);
    const base = variants.get(choice.modelId);
    if (!base) return false;
    const nextConfig = cleanVariantConfig(base, choice, service.modelIds);
    const secret = await resolveKey(choice.provider, null);
    const role = await filesFor(entry.agentId);
    if (ticket.aborted || caller.aborted || snap.epoch.aborted || entries.get(entry.scope) !== entry) return false;
    const profile = createModelProfile(nextConfig, secret);
    entry.model.activate(profile, role, null, [], snap.saved);
    entry.explicitOffline = false;
    return true;
  }
  async function persistChoiceSelection(choice, snap) {
    const service = snap.providers.find(p => p.baseUrl === choice.provider);
    if (!service) return;
    const variants = modelConfigs(service, snap.saved);
    const base = variants.get(choice.modelId);
    if (!base) return;
    const updated = cleanVariantConfig(base, choice, service.modelIds);
    const normalized = createModelProfile(updated, 'persist-selection-check');
    normalized.revoke();
    if (windowConfigs.has(choice.provider)) {
      windowConfigs.delete(choice.provider);
      windowConfigs.set(choice.provider, normalized.config);
    }
    const diskList = await (await settings()).list();
    if (diskList.some(p => p.baseUrl === choice.provider)) {
      await (await settings()).save({ config: normalized.config, aliases: snap.saved?.aliases ?? [] });
      remembered = undefined;
    }
  }
  function ensureEntry(scope) {
    if (entries.has(scope)) return entries.get(scope);
    for (const agent of registry.listAgents()) {
      const topicsList = registry.listTopics(agent.id);
      if (Array.isArray(topicsList)) {
        const hit = topicsList.find(t => t.scope === scope);
        if (hit) {
          executorFor(hit);
          return entries.get(scope);
        }
      }
    }
    return undefined;
  }
  function executorFor({ scope, agentId, id }) {
    if (entries.has(scope)) return entries.get(scope).binding;
    const approve = message => async value => {
      const identity = model.identity;
      const valid = () => identity && !identity.aborted && identity === model.identity && model.state().online &&
        !wc.isDestroyed() && wc.getURL() === url && entries.get(scope)?.model === model;
      if (!valid()) return false;
      const topic = registry.listTopics(agentId).find(item => item.id === id);
      if (!topic) return false;
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', buttons: ['取消', '仅允许这一次'], defaultId: 0, cancelId: 0, message,
        detail: JSON.stringify(value) + '\n\n话题：' + JSON.stringify(topic.name) +
          '\n结果将发给 ' + model.config.modelId + ' · ' + model.config.baseUrl + '。请勿批准含隐私或令牌的请求。',
      });
      return response === 1 && valid();
    };
    function optionalPacks(policy) {
      const packs = [];
      const search = webSearch({ key: sessionBraveKey || process.env.THREADFOLD_BRAVE_SEARCH_KEY,
        approve: approve('将以下搜索词发送给 Brave Search？可能计费。') });
      if (search) packs.push({ id: 'web-search', version: '1', loaded: false,
        manual: search.description, readers: [search] });
      if (process.env.THREADFOLD_URL_FETCH === '1' || policy?.urlFetch === 'ask') {
        const page = urlFetch({ approve: approve('访问以下网址并将正文发给当前模型？') });
        packs.push({ id: 'url-fetch', version: '1', loaded: false,
          manual: page.description, readers: [page] });
      }
      return packs;
    }
    const model = createTopicModel(state => {
      const providers = model.providers();
      sendMode({ scope, ...state, providers, provider: model.config?.baseUrl,
        reasoningEffort: model.config?.reasoningEffort, explicitOffline: !!entry?.explicitOffline });
    }, optionalPacks, readPolicy);
    const entry = { scope, agentId, id, model, explicitOffline: false };
    entries.set(scope, entry);
    async function nameTopic(input, initial) {
      const firstTurn = input.history.turns[0];
      const fallbackSubject = firstTurn.user || firstTurn.images?.[0]?.name || '图片对话';
      let name = topicTitle(fallbackSubject);
      if (initial.approved && isTextOrNonEmpty(firstTurn.user) && model.state().online && model.config === initial.config) {
        try {
          const suggestion = await model.suggestTitle(input);
          if (suggestion && model.config === initial.config && model.state().online) name = topicTitle(suggestion);
        } catch { /* Title failure must not fail a completed answer; keep the local subject. */ }
      }
      const renamed = await registry.renameTopic(agentId, id, name, initial.name);
      if (!renamed.error) sendMode({ renamed });
    }
    function bindRun() {
      const inner = model.bindRun();
      if (inner.mode === 'online') {
        const initial = entry.initial;
        delete entry.initial;
        return {
          ...inner,
          async execute(input) {
            const answer = await inner.execute(input);
            if (initial && input.history.turns.length === 1) {
              void nameTopic(input, initial).catch(() => sendMode({ scope, titleError: true }));
            }
            return answer;
          },
        };
      }
      // An offline send must stay offline even if settings change during history.begin.
      const choice = !entry.explicitOffline && globalChoice;
      if (!choice) return inner;
      const revoked = AbortSignal.any([resetEpoch.signal, lease(choice.provider)]);
      return {
        mode: 'inherit', revoked,
        async execute(input) {
          revoked.throwIfAborted();
          const snap = await catalogSnapshot();
          if (revoked.aborted || input.signal.aborted || entry.explicitOffline || model.state().online ||
              !await activateEntryFromCatalog(entry, choice, snap, AbortSignal.any([revoked, input.signal]))) {
            throw new Error('FORBIDDEN');
          }
          revoked.throwIfAborted();
          const initial = entry.initial;
          delete entry.initial;
          if (initial && !model.state().online) initial.approved = false;
          const activeBinding = model.bindRun();
          const answer = await activeBinding.execute(input);
          if (initial && input.history.turns.length === 1) {
            void nameTopic(input, initial).catch(() => sendMode({ scope, titleError: true }));
          }
          return answer;
        },
      };
    }
    const binding = { bindRun };
    entry.binding = binding;
    return binding;
  }
  function revoke(scope) {
    const entry = entries.get(scope);
    if (!entry) return;
    const session = topics.get(scope);
    if (entry.model.state().online && session?.activeRunId) session.stop(session.activeRunId);
    entry.explicitOffline = true;
    entry.model.revoke();
  }
  function dropScopes(scopes) {
    for (const scope of scopes) {
      const entry = entries.get(scope);
      if (entry) {
        entry.model.revoke();
        entries.delete(scope);
      }
    }
  }
  function revokeProviderEverywhere(address) {
    for (const [scope, entry] of entries) {
      if (!entry.model.hasGrant(address)) continue;
      const session = topics.get(scope);
      if (entry.model.config?.baseUrl === address && entry.model.state().online && session?.activeRunId) {
        session.stop(session.activeRunId);
      }
      entry.model.revokeProvider(address);
    }
  }
  function detach() {
    if (!setup) return;
    const view = setup;
    cancelLookup();
    setup = undefined;
    ipcMain.removeHandler('fold:setup');
    if (!win.isDestroyed()) win.contentView.removeChildView(view);
    view.webContents.close();
  }
  function reset() {
    detach();
    invalidateAll();
    windowConfigs.clear();
    sessionKeys.clear();
    remembered = undefined;
    globalChoice = undefined;
    for (const [scope, entry] of entries) {
      const session = topics.get(scope);
      if (entry.model.state().online && session?.activeRunId) session.stop(session.activeRunId);
      entry.explicitOffline = false;
      delete entry.initial;
      entry.model.revoke();
    }
  }
  wc.on('render-process-gone', reset);
  wc.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) reset();
  });
  win.once('closed', () => {
    reset();
    entries.clear();
    unsubscribe?.();
    ipcMain.removeHandler('fold:web-tools');
    ipcMain.removeHandler('fold:configure');
    ipcMain.removeHandler('fold:catalog');
    ipcMain.removeListener('fold:panel', layout);
    ipcMain.removeHandler('fold:select-model');
  });

  ipcMain.handle('fold:catalog', async event => {
    if (!trusted(event, wc, url)) return denied;
    try {
      const snap = await catalogSnapshot();
      return { providers: snap.providers, defaultModel: snap.defaultModel, globalOffline: snap.globalOffline };
    } catch { return { error: '无法读取已存的模型配置。' }; }
  });

  ipcMain.handle('fold:select-model', async (event, scope, choice) => {
    if (!trusted(event, wc, url) || setup) return denied;
    if (choice !== false && (!choice || typeof choice !== 'object' || Object.keys(choice).length !== 3 ||
        typeof choice.provider !== 'string' || typeof choice.modelId !== 'string')) return denied;
    const entry = typeof scope === 'string' ? ensureEntry(scope) : null;
    if (scope !== null && !entry) return denied;
    if (entry && topics.get(scope)?.activeRunId) return { error: '请等当前消息处理完毕后再切换模型。' };
    try {
      if (choice === false) {
        if (entry) {
          entry.explicitOffline = true;
          if (!entry.model.select(false)) {
            sendMode({ scope, modelId: null, online: false, usage: null, providers: entry.model.providers(), explicitOffline: true });
          }
        } else {
          globalChoice = false;
          await broadcastGlobal();
        }
        return { ok: true };
      }
      const snap = await catalogSnapshot();
      if (entry) {
        const ok = await activateEntryFromCatalog(entry, choice, snap);
        if (!ok) return denied;
      } else {
        const service = snap.providers.find(p => p.baseUrl === choice.provider && p.ready);
        if (!service || !service.modelIds.includes(choice.modelId)) return denied;
        const probe = createModelProfile({
          ...modelConfigs(service, snap.saved).get(choice.modelId),
          ...(choice.reasoningEffort == null ? {} : { reasoningEffort: choice.reasoningEffort }),
        }, 'validate-choice');
        probe.revoke();
      }
      globalChoice = { provider: choice.provider, modelId: choice.modelId, reasoningEffort: choice.reasoningEffort ?? null };
      await persistChoiceSelection(globalChoice, snap);
      await broadcastGlobal();
      return { ok: true };
    } catch (error) {
      if (error.message === 'INVALID_PROFILE' || error.message === 'KEY_UNAVAILABLE') return denied;
      throw error;
    }
  });

  function layout(event, rect) {
    if (!setup || !trusted(event, wc, url)) return;
    if (!rect) return detach();
    const { x, y, width, height, dark } = rect;
    const bounds = win.getContentBounds();
    if (![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 ||
        width <= 0 || height <= 0 || x + width > bounds.width || y + height > bounds.height) {
      setup.setVisible(false);
      return;
    }
    const zoom = wc.getZoomFactor();
    if (setup.webContents.getZoomFactor() !== zoom) setup.webContents.setZoomFactor(zoom);
    setup.setBounds({ x, y, width, height });
    setup.setVisible(true);
    setup.webContents.send('fold:appearance', dark);
  }
  ipcMain.on('fold:panel', layout);
  ipcMain.handle('fold:configure', async (event, target, preset) => {
    if (!trusted(event, wc, url) || setup) return denied;
    let entry = typeof target === 'string' ? ensureEntry(target) : undefined;
    const agentId = entry ? entry.agentId : (target && typeof target === 'object' ? target.agentId : null);
    let rows = [];
    let agent = '全局模型';
    if (agentId) {
      rows = registry.listTopics(agentId);
      if (rows.error) return denied;
      const agentRow = registry.listAgents().find(item => item.id === agentId);
      if (!agentRow) return denied;
      agent = agentRow.name;
    }
    let row = entry && rows.find(item => item.id === entry.id);
    const topic = agentId ? (row?.name ?? '新对话') : '所有助手通用';
    const child = setup = new WebContentsView({
      webPreferences: { preload, partition: 'model-setup', sandbox: true, contextIsolation: true,
        nodeIntegration: false, spellcheck: false, devTools: false },
    });
    child.setBackgroundColor('#00000000');
    child.setVisible(false);
    win.contentView.addChildView(child);
    const frame = child.webContents;
    bindZoom(frame);
    frame.setWindowOpenHandler(() => ({ action: 'deny' }));
    frame.on('will-navigate', event => event.preventDefault());
    const allowed = new Set([page, new URL('form.mjs', page).href, new URL('form.css', page).href,
      new URL('../vchat/glass-select.css', page).href]);
    frame.session.webRequest.onBeforeRequest(({ url }, reply) => reply({ cancel: !allowed.has(url) }));
    frame.session.setPermissionRequestHandler((_, __, reply) => reply(false));
    let selection, busy = false;
    const lifetime = new AbortController();
    frame.once('destroyed', () => {
      lifetime.abort();
      selection?.grant.revoke();
    });
    frame.once('render-process-gone', () => { if (setup === child) detach(); });

    async function apply({ config, models, key, system, remember, rememberKey, suggestTitle, retrieval, search }) {
      if (typeof rememberKey !== 'boolean' || typeof retrieval !== 'boolean' || typeof search !== 'boolean') return denied;
      if ((retrieval || search) && !selection?.references.size) return denied;
      if (typeof system !== 'string' || typeof remember !== 'boolean' || typeof suggestTitle !== 'boolean' || (entry && suggestTitle)) return denied;
      if (!agentId && (system.trim() || selection || suggestTitle || retrieval || search)) return denied;
      if (row && topics.get(row.scope)?.activeRunId) return { error: '请等当前消息处理完毕后再切换模型。' };
      const secret = await resolveKey(config.baseUrl, key);
      if (setup !== child) return denied;
      const profile = createModelProfile(config, secret);
      let accepted = false;
      try {
        const { baseUrl } = profile.config;
        let normalizedVariants;
        if (models !== undefined) {
          if (!Array.isArray(models)) return denied;
          normalizedVariants = models.map(item => {
            const p = createModelProfile({ ...item, baseUrl }, 'variant-check');
            p.revoke();
            return p.config;
          }).filter(item => item.modelId !== profile.config.modelId);
        }
        const resources = selection?.grant;
        if (selection?.address && selection.address !== baseUrl) return denied;
        const hasTopicBindings = Boolean(system.trim() || selection || suggestTitle);
        let prompt = null;
        let readers = [];
        if (agentId) {
          const localCtx = createLocalContext({ system, retrieval, search }, selection);
          prompt = localCtx.prompt;
          readers = localCtx.readers;
          if (!system.trim()) {
            const role = await filesFor(agentId);
            await role.snapshot(lifetime.signal);
            if (setup !== child) return denied;
            prompt = prompt ? {
              signal: prompt.signal,
              async snapshot(signal, user, activity) {
                const base = await role.snapshot(signal);
                const { optional } = await localCtx.prompt.snapshot(signal, user, activity);
                return { ...base, optional };
              },
            } : role;
          }
        }
        const store = await settings();
        let saved = await store.load();
        if (setup !== child) return denied;
        if (!row && agentId && hasTopicBindings) {
          if (registry.listTopics(agentId).length !== rows.length) return { error: '话题已变化，请重新打开设置。' };
          const created = await registry.createTopic(agentId, topic);
          if (created.error) return { error: '新话题保存失败，未授权。' };
          row = created;
          sendMode({ created });
        }
        if (row && !entry) {
          const selected = await registry.select(agentId, row.id);
          if (selected.error || setup !== child) return denied;
          entry = ensureEntry(row.scope);
        }
        if (row && topics.get(row.scope)?.activeRunId) return { error: '请等当前消息处理完毕后再切换模型。' };
        if (remember || rememberKey) {
          const otherSavedModels = saved?.models
            ? [saved.config, ...saved.models].filter(m => m.baseUrl !== baseUrl)
            : [];
          const payload = { config: profile.config, aliases: saved?.aliases ?? [] };
          if (normalizedVariants?.length || otherSavedModels.length) {
            payload.models = [...(normalizedVariants ?? []), ...otherSavedModels];
          }
          await store.save(payload);
          remembered = undefined;
          saved = await store.load();
          if (rememberKey && (key !== null || sessionKeys.has(baseUrl))) await keys.save(baseUrl, secret);
        }
        if (setup !== child) return denied;
        if (rememberKey) unavailable.delete(baseUrl);
        if (rememberKey) sessionKeys.delete(baseUrl);
        else if (key !== null) sessionKeys.set(baseUrl, secret);
        windowConfigs.delete(baseUrl);
        windowConfigs.set(baseUrl, profile.config);
        globalChoice = {
          provider: baseUrl,
          modelId: profile.config.modelId,
          reasoningEffort: profile.config.reasoningEffort ?? null,
        };
        if (row && entry) {
          entry.explicitOffline = false;
          entry.model.activate(profile, prompt, resources, readers, saved);
          if (suggestTitle) entry.initial = { name: row.name, approved: true, config: profile.config };
          accepted = true;
        }
        if (resources && accepted) selection = undefined;
        await broadcastGlobal();
        return { ok: true };
      } finally {
        if (!accepted) profile.revoke();
      }
    }

    ipcMain.handle('fold:setup', async (event, request) => {
      if (setup !== child || !trusted(event, frame, page) || busy || !request || typeof request.op !== 'string') return denied;
      const listing = request.op === 'discover';
      const reference = request.op === 'references';
      const keyCount = Object.keys(request).length;
      const validCount = (listing || request.op === 'setBraveKey') ? keyCount === 3
        : request.op === 'allowVcp' ? keyCount === 4
        : request.op === 'apply' ? (keyCount === 9 || keyCount === 10)
        : (reference || request.op === 'forgetKey' || request.op === 'removeProvider') ? keyCount === 2
        : keyCount === 1;
      if (!validCount) return denied;
      cancelLookup();
      if (listing) {
        const controller = lookup = new AbortController();
        try {
          const secret = await resolveKey(request.baseUrl, request.key);
          if (lookup !== controller) return denied;
          const ids = await discoverModels(request.baseUrl, secret, controller.signal);
          return lookup === controller ? { ids } : denied;
        } catch (error) {
          if (lookup !== controller) return denied;
          if (error.message === 'KEY_UNAVAILABLE') return { error: '本机密钥不可用，请重新输入。' };
          return { error: discoveryMessage(error) };
        } finally {
          if (lookup === controller) lookup = undefined;
        }
      }
      busy = true;
      try {
        switch (request.op) {
          case 'init': {
            const snap = await catalogSnapshot();
            const current = entry?.model.config ?? (
              !entry?.explicitOffline && snap.defaultModel
                ? modelConfigs(snap.providers.find(p => p.baseUrl === snap.defaultModel.provider) ?? {}, snap.saved).get(snap.defaultModel.modelId) ?? null
                : null
            );
            const { providers, saved, savedKeys } = snap;
            let config = current ?? providers[0] ?? null;
            if (preset && typeof preset === 'object' && Object.keys(preset).length === 2) {
              const match = providers.find(item => item.baseUrl === preset.provider);
              if (match && (match.modelIds ?? [match.modelId]).includes(preset.modelId)) {
                config = modelConfigs(match, saved).get(preset.modelId);
              }
            }
            return {
              hasAgent: !!agentId,
              topic,
              agent,
              config,
              current: entry?.model.config ?? null,
              defaultModel: snap.defaultModel,
              explicitOffline: !!entry?.explicitOffline,
              providers,
              variants: saved?.models ? [saved.config, ...saved.models] : (saved?.config ? [saved.config] : []),
              canSaveKey: keys.available(),
              savedKeys: [...savedKeys],
              temporary: [...sessionKeys.keys()],
              local: entry?.model.configs() ?? [],
              active: !!entry?.model.config,
              first: !!agentId && !row,
              sources: entry?.model.sources() ?? { tools: null, memory: null },
            };
          }
          case 'allowVcp': case 'forget': {
            if (!row || !entry) return denied;
            if (!entry.model.identity && !entry.explicitOffline) {
              const snap = await catalogSnapshot();
              if (snap.defaultModel) await activateEntryFromCatalog(entry, snap.defaultModel, snap);
            }
            const model = entry.model;
            const identity = model.identity;
            if (!identity) return denied;
            const session = topics.get(row.scope);
            const { baseUrl, modelId } = model.config;
            const target = agent + ' · ' + topic + '\n' + baseUrl + ' · ' + modelId;
            const valid = () => setup === child && model.identity === identity && !identity.aborted && !lifetime.signal.aborted;
            if (request.op === 'forget') {
              const { response } = await dialog.showMessageBox(win, {
                type: 'question', message: '隔离这个话题的旧上下文？',
                detail: target + '\n停止正在生成的在线回答，隔离本话题所有服务的旧问答，撤销记忆、笔记和本地资料权限。之后只发送新对话与角色指令。保留本机记录，不删除原始资料，也不能收回已发送的内容。',
                buttons: ['取消', '隔离旧上下文'], defaultId: 0, cancelId: 0,
              });
              if (!valid()) return denied;
              if (response === 1) {
                if (session?.activeRunId) session.stop(session.activeRunId);
                model.forget(identity, { async snapshot(signal) {
                  return (await filesFor(agentId)).snapshot(signal);
                } });
              }
              return { sources: model.sources(), isolated: response === 1 };
            }
            if (session?.activeRunId || model.sources().memory) return denied;
            const { port, diary, token } = request;
            const source = createVcpMemory({ port, diary, token });
            let accepted = false;
            try {
              const { response } = await dialog.showMessageBox(win, {
                type: 'question', message: '允许每轮在线提问查询本机 VCP 日记？',
                detail: target + '\n只读服务：http://127.0.0.1:' + port + '/v1/memory/search\n日记库：' + diary +
                  '\n本轮提问会发送给 VCP，可能经其配置的嵌入或重排服务处理。最多将 3 条、共 8 KiB 的命中内容发给当前模型。本应用只在授权期间保留只读令牌。若另允许主动检索，模型每轮还可向同一服务发送一次自拟查询（可能含对话内容），并额外接收最多 3 条、8 KiB。',
                buttons: ['取消', '仅自动召回', '自动召回并允许主动检索'], defaultId: 0, cancelId: 0,
              });
              if (!valid() || session?.activeRunId) return denied;
              if (response === 1 || response === 2) {
                model.setSource(identity, 'memory', response === 2 ? { ...source, allowSearch: true } : source);
                accepted = true;
              }
              return { sources: model.sources() };
            } finally {
              if (!accepted) source.revoke();
            }
          }
          case 'folder': {
            if (!agentId) return denied;
            const folder = await (await filesFor(agentId)).check();
            if (setup !== child) return denied;
            return await shell.openPath(folder) ? { error: '无法打开角色目录。' } : { ok: true };
          }
          case 'allowNote': case 'denyNote': case 'allowRecall': case 'denyRecall': {
            if (!row || !entry) return denied;
            if (!entry.model.identity && !entry.explicitOffline) {
              const snap = await catalogSnapshot();
              if (snap.defaultModel) await activateEntryFromCatalog(entry, snap.defaultModel, snap);
            }
            const model = entry.model;
            const identity = model?.identity;
            if (!identity) return denied;
            const kind = request.op.endsWith('Note') ? 'tools' : 'memory';
            const session = topics.get(row.scope);
            if (request.op.startsWith('allow')) {
              if (model.sources()[kind] || session?.activeRunId) return denied;
              const { baseUrl, modelId, modelIds } = model.config;
              const target = `${baseUrl} · ${(modelIds ?? [modelId]).join('、')}`;
              const signal = AbortSignal.any([identity, lifetime.signal]);
              const value = await approveNote(win, dialog, `${agent} · ${topic}`, target, signal, kind);
              if (setup !== child || signal.aborted || session?.activeRunId) return denied;
              if (value) model.setSource(identity, kind, value);
            } else if (model.sources()[kind]) {
              if (model.state().online && session?.activeRunId) session.stop(session.activeRunId);
              model.setSource(identity, kind, null);
            }
            return { sources: model.sources() };
          }
          case 'forgetKey': {
            const address = normalizeBaseUrl(request.baseUrl);
            await forgetKey(address);
            return { ok: true };
          }
          case 'removeProvider': {
            const address = normalizeBaseUrl(request.baseUrl);
            await forgetKey(address);
            windowConfigs.delete(address);
            await (await settings()).remove(address);
            remembered = undefined;

            await broadcastGlobal();
            return { ok: true };
          }
          case 'clear':
            invalidateAll();
            globalChoice = false;
            sessionKeys.clear();
            for (const scope of entries.keys()) revoke(scope);
            await updateBraveKey(null, false);
            for (const { baseUrl } of await publicProviders()) await keys.forget(baseUrl);
            await (await settings()).clear();
            sessionKeys.clear();
            windowConfigs.clear();
            remembered = undefined;
            globalChoice = null;
            await broadcastGlobal();
            return { ok: true };
          case 'resetFiles':
            selection?.grant.revoke();
            selection = undefined;
            return { ok: true };
          case 'references':
          case 'files': {
            if (!agentId) return denied;
            const address = reference ? normalizeBaseUrl(request.baseUrl) : selection?.address;
            if (selection?.address && selection.address !== address) return denied;
            const { canceled, filePaths } = await dialog.showOpenDialog(win, {
              title: reference ? '选择本地参考资料（Agent 或 TVStxt 中的文本）' : '选择同一本地目录下 Agent 或 TVStxt 中的文件',
              properties: ['openFile', 'multiSelections'],
              filters: [{ name: 'VCP 文本', extensions: ['txt'] }],
            });
            if (canceled) return { aliases: [] };
            const next = selectedFiles(selection, filePaths);
            next.grant = await openVcpResources({ root: next.root, files: next.files });
            if (setup !== child) { next.grant.revoke(); return denied; }
            selection?.grant.revoke();
            next.address = address;
            const selected = reference ? next.references : next.templates;
            for (const alias of next.aliases) selected.add(alias);
            selection = next;
            return { aliases: next.aliases, selected: [...selected] };
          }
          case 'cancelDiscovery': return { ok: true };
          case 'braveStatus':
            await ensureBraveLoaded();
            return webToolsStatus();
          case 'setBraveKey': {
            if (typeof request.persist !== 'boolean') return denied;
            const k = typeof request.key === 'string' ? request.key.trim() : '';
            if (k.length < 8 || k.length > 256 || /\s|[\p{Cc}]/u.test(k)) {
              return { error: '请输入有效的单行搜索密钥（不含空格）。' };
            }
            try { await updateBraveKey(k, request.persist); }
            catch { return { error: '无法保存搜索密钥。' }; }
            return { ok: true, ...webToolsStatus() };
          }
          case 'clearBraveKey':
            await updateBraveKey(null, false);
            return webToolsStatus();
          case 'close': wc.send('fold:close-preferences'); return { ok: true };
          case 'offline':
            if (row && entry) {
              revoke(row.scope);
            } else {
              globalChoice = false;
            }
            await broadcastGlobal();
            return { ok: true };
          case 'apply': return await apply(request);
          default: return denied;
        }
      } catch (error) {
        if (error.message === 'KEY_UNAVAILABLE') return { error: '本机密钥不可用，请重新输入或取消记住密钥。' };
        if (error.message === 'INVALID_SOURCE') return { error: '请检查本机端口、单个日记库名和只读令牌。' };
        if (error.message === 'CATALOG_LIMIT') return { error: '已存模型过多，请先整理列表。' };
        if (error.message === 'INVALID_PROFILE') return { error: '请检查地址（须以 /v1 结尾）、模型 ID、密钥与参数。' };
        if (error.message === 'INVALID_RESOURCES') return { error: '请选择同一根目录下 Agent 或 TVStxt 内的有效文件，别名不能冲突。' };
        if (/^(INVALID_AGENT|INVALID_PROMPT|PROMPT_)/.test(error.message)) {
          return { error: request.system?.trim() ? '请检查系统模板。' : '请检查角色目录中的 system.md。' };
        }
        return { error: '操作失败，请检查本地配置、权限或模板。' };
      } finally { busy = false; }
    });
    try {
      await frame.loadURL(page);
      return { ok: true };
    } catch {
      if (setup === child) detach();
      return { error: '模型设置未能打开。' };
    }
  });
  executorFor.dropScopes = dropScopes;
  return executorFor;
}
