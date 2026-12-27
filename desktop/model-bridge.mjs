import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelConfigs } from './model-catalog.mjs';
import { createTopicModel } from './topic-model.mjs';
import { topicTitle } from './vchat/registered.mjs';
import { fromMainFrame as trusted } from '../runtime/ipc.cjs';
import { createModelProfile, discoverModels, normalizeBaseUrl } from '../runtime/model-profile.mjs';
import { modelKeys } from './model-keys.mjs';
import { agentFiles } from '../runtime/prompt/agent.mjs';
import { approveNote } from './note-tool.mjs';
import { openProfileStore } from '../runtime/profile-store.mjs';
import { openVcpResources } from '../runtime/adapters/vcp-resources.mjs';
import { createLocalContext } from '../runtime/local-retrieval.mjs';

const page = new URL('./model/index.html', import.meta.url).href;
const preload = fileURLToPath(new URL('./model/preload.cjs', import.meta.url));
const denied = { error: '请求未获授权。' };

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

export function modelBridge({ ipcMain, WebContentsView, dialog, shell, bindZoom, safeStorage }, win, url, root, registry, topics, modelRoot = root) {
  // A separate credential store must never redirect role reads outside the topic data root.
  const filesFor = id => agentFiles(root, id, () => registry.listAgents().find(row => row.id === id).name);
  const keys = modelKeys(modelRoot, safeStorage);
  const wc = win.webContents;
  const entries = new Map();
  const windowConfigs = new Map();
  let setup, storage, lookup, remembered;
  function cancelLookup() {
    lookup?.abort();
    lookup = undefined;
  }
  const settings = () => storage ??= openProfileStore(modelRoot);
  async function publicProviders() {
    // Only immutable public configs enter this directory, never topic grants.
    const saved = await (remembered ??= settings().then(store => store.list()).catch(error => {
      remembered = storage = undefined;
      throw error;
    }));
    const providers = Array.from(windowConfigs.values()).reverse();
    for (const config of saved) if (!windowConfigs.has(config.baseUrl)) providers.push(config);
    return providers;
  }
  function executorFor({ scope, agentId, id }) {
    const model = createTopicModel(state => {
      if (wc.isDestroyed() || wc.getURL() !== url) return;
      const providers = model.providers();
      wc.send('fold:mode', { scope, ...state, providers, provider: model.config?.baseUrl,
        reasoningEffort: model.config?.reasoningEffort });
    });
    const entry = { agentId, id, model, temporaryKeys: new Map() };
    entries.set(scope, entry);
    async function nameTopic(input, initial) {
      let name = topicTitle(input.history.turns[0].user);
      if (initial.approved && model.state().online && model.config === initial.config) {
        try {
          const suggestion = await model.suggestTitle(input);
          if (suggestion && model.config === initial.config && model.state().online) name = topicTitle(suggestion);
        } catch { /* Title failure must not fail a completed answer; keep the local subject. */ }
      }
      const renamed = await registry.renameTopic(agentId, id, name, initial.name);
      if (!renamed.error && !wc.isDestroyed() && wc.getURL() === url) wc.send('fold:mode', { renamed });
    }
    return async input => {
      const initial = entry.initial;
      delete entry.initial;
      if (initial && !model.state().online) initial.approved = false;
      const answer = await model.execute(input);
      if (initial && input.history.turns.length === 1) {
        void nameTopic(input, initial).catch(() => {
          if (!wc.isDestroyed() && wc.getURL() === url) wc.send('fold:mode', { scope, titleError: true });
        });
      }
      return answer;
    };
  }
  function revoke(scope) {
    const { model, temporaryKeys } = entries.get(scope);
    temporaryKeys.clear();
    const session = topics.get(scope);
    if (model.state().online && session.activeRunId) session.stop(session.activeRunId);
    model.revoke();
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
    windowConfigs.clear();
    remembered = undefined;
    for (const scope of entries.keys()) revoke(scope);
  }
  wc.on('render-process-gone', reset);
  wc.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) reset();
  });
  win.once('closed', () => {
    reset();
    ipcMain.removeHandler('fold:configure');
    ipcMain.removeHandler('fold:catalog');
    ipcMain.removeListener('fold:panel', layout);
    ipcMain.removeHandler('fold:select-model');
  });

  ipcMain.handle('fold:catalog', async event => {
    if (!trusted(event, wc, url)) return denied;
    try { return { providers: await publicProviders() }; }
    catch { return { error: '无法读取已存的模型配置。' }; }
  });

  ipcMain.handle('fold:select-model', (event, scope, choice) => {
    if (!trusted(event, wc, url) || setup) return denied;
    const entry = entries.get(scope);
    if (!entry?.model.config) return denied;
    if (topics.get(scope).activeRunId) return { error: '请等当前消息处理完毕后再切换模型。' };
    try { return entry.model.select(choice) ? { ok: true } : denied; }
    catch (error) {
      if (error.message === 'INVALID_PROFILE') return denied;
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
    const entry = entries.get(target);
    const agentId = entry ? entry.agentId : target?.agentId;
    const rows = registry.listTopics(agentId);
    if (rows.error) return denied;
    let row = entry && rows.find(item => item.id === entry.id);
    const topic = row?.name ?? '新对话';
    const agent = registry.listAgents().find(item => item.id === agentId).name;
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

    // Only this topic's setup view can reuse a temporary grant. Never put it in windowConfigs.
    function resolveKey(address, key) {
      if (key !== null) return key;
      const url = normalizeBaseUrl(address);
      return entry?.temporaryKeys.get(url) ?? keys.load(url);
    }

    async function apply({ config, key, system, remember, rememberKey, suggestTitle, retrieval, search }) {
      if (typeof rememberKey !== 'boolean' || typeof retrieval !== 'boolean' || typeof search !== 'boolean') return denied;
      if ((retrieval || search) && !selection?.references.size) return denied;
      if (typeof system !== 'string' || typeof remember !== 'boolean' || typeof suggestTitle !== 'boolean' || (entry && suggestTitle)) return denied;
      const secret = await resolveKey(config.baseUrl, key);
      if (setup !== child) return denied;
      const profile = createModelProfile(config, secret);
      let accepted = false;
      try {
        const { baseUrl } = profile.config;
        const resources = selection?.grant;
        if (selection?.address && selection.address !== baseUrl) return denied;
        const { prompt: local, readers } = createLocalContext({ system, retrieval, search }, selection);
        let prompt = local;
        if (!system.trim()) {
          const role = await filesFor(agentId);
          await role.snapshot(lifetime.signal);
          if (setup !== child) return denied;
          // With no explicit template, local context contributes only reference data.
          prompt = local ? {
            signal: local.signal,
            async snapshot(signal, user, activity) {
              const base = await role.snapshot(signal);
              const { tail } = await local.snapshot(signal, user, activity);
              return { ...base, tail: [base.tail, tail].filter(Boolean).join('\n') };
            },
          } : role;
        }
        const store = await settings();
        const saved = await store.load();
        if (setup !== child) return denied;
        if (remember || rememberKey) {
          await store.save({ config: profile.config, aliases: saved?.aliases ?? [] });
          remembered = undefined;
          if (rememberKey && (key !== null || entry?.temporaryKeys.has(baseUrl))) await keys.save(baseUrl, secret);
        }
        if (setup !== child) return denied;
        if (!row) {
          if (registry.listTopics(agentId).length !== rows.length) return { error: '话题已变化，请重新打开设置。' };
          const created = await registry.createTopic(agentId, topic);
          if (created.error) return { error: '新话题保存失败，未授权。' };
          row = created;
          if (!wc.isDestroyed() && wc.getURL() === url) wc.send('fold:mode', { created });
        }
        if (!entry) {
          const selected = await registry.select(agentId, row.id);
          if (selected.error || setup !== child) return denied;
        }
        if (topics.get(row.scope).activeRunId) return { error: '请等当前消息处理完毕后再切换模型。' };
        const opened = entries.get(row.scope);
        opened.model.activate(profile, prompt, resources, readers, saved);
        if (rememberKey) opened.temporaryKeys.delete(baseUrl);
        else if (key !== null) opened.temporaryKeys.set(baseUrl, secret);
        windowConfigs.delete(baseUrl);
        windowConfigs.set(baseUrl, profile.config);
        if (!entry) opened.initial = { name: row.name, approved: suggestTitle, config: profile.config };
        selection = undefined; // The topic now owns the resource grant.
        accepted = true;
        return { ok: true };
      } finally {
        if (!accepted) profile.revoke();
      }
    }

    ipcMain.handle('fold:setup', async (event, request) => {
      if (setup !== child || !trusted(event, frame, page) || busy || !request) return denied;
      const listing = request.op === 'discover';
      const reference = request.op === 'references';
      const fields = listing ? 3 : request.op === 'apply' ? 9 : reference || request.op === 'forget' ? 2 : 1;
      if (Object.keys(request).length !== fields) return denied;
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
            const current = entry?.model.config;
            const providers = await publicProviders();
            const saved = await (await settings()).load();
            let config = current ?? providers[0] ?? null;
            if (preset && typeof preset === 'object' && Object.keys(preset).length === 2) {
              const match = providers.find(item => item.baseUrl === preset.provider);
              if (match && (match.modelIds ?? [match.modelId]).includes(preset.modelId)) {
                config = modelConfigs(match, saved).get(preset.modelId);
              }
            }
            return { topic, agent, config, current, providers, variants: saved?.models ? [saved.config, ...saved.models] : [], canSaveKey: keys.available(), savedKeys: await keys.list(providers),
              temporary: entry ? [...entry.temporaryKeys.keys()] : [], local: entry?.model.configs() ?? [], active: !!current, first: !row,
              sources: entry?.model.sources() ?? { tools: null, memory: null } };
          }
          case 'folder': {
            const folder = await (await filesFor(agentId)).check();
            if (setup !== child) return denied;
            return await shell.openPath(folder) ? { error: '无法打开角色目录。' } : { ok: true };
          }
          case 'allowNote': case 'denyNote': case 'allowRecall': case 'denyRecall': {
            const model = entry?.model;
            const identity = model?.identity;
            if (!identity) return denied;
            const kind = request.op.endsWith('Note') ? 'tools' : 'memory';
            const session = topics.get(row.scope);
            if (request.op.startsWith('allow')) {
              if (model.sources()[kind] || session.activeRunId) return denied;
              const { baseUrl, modelId, modelIds } = model.config;
              const target = `${baseUrl} · ${(modelIds ?? [modelId]).join('、')}`;
              const signal = AbortSignal.any([identity, lifetime.signal]);
              const value = await approveNote(win, dialog, `${agent} · ${topic}`, target, signal, kind);
              if (setup !== child || signal.aborted || session.activeRunId) return denied;
              if (value) model.setSource(identity, kind, value);
            } else if (model.sources()[kind]) {
              if (model.state().online && session.activeRunId) session.stop(session.activeRunId);
              model.setSource(identity, kind, null);
            }
            return { sources: model.sources() };
          }
          case 'forget':
            await keys.forget(normalizeBaseUrl(request.baseUrl));
            return { ok: true };
          case 'clear':
            for (const address of await keys.list(await publicProviders())) await keys.forget(address);
            await (await settings()).clear();
            windowConfigs.clear();
            remembered = undefined;
            return { ok: true };
          case 'resetFiles':
            selection?.grant.revoke();
            selection = undefined;
            return { ok: true };
          case 'references':
          case 'files': {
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
          case 'close': wc.send('fold:close-preferences'); return { ok: true };
          case 'offline':
            if (!entry) return denied;
            revoke(row.scope);
            return { ok: true };
          case 'apply': return await apply(request);
          default: return denied;
        }
      } catch (error) {
        if (error.message === 'KEY_UNAVAILABLE') return { error: '本机密钥不可用，请重新输入或取消记住密钥。' };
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
  return executorFor;
}
