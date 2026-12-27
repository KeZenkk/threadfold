import { webSearch } from './web-search.mjs';
import { agentFiles } from '../runtime/prompt/agent.mjs';
import { fileURLToPath } from 'node:url';
import { createTopicModel } from './topic-model.mjs';
import { approveNote } from './note-tool.mjs';
import { createVcpMemory } from '../runtime/vcp-memory.mjs';
import { fromMainFrame as trusted } from '../runtime/ipc.cjs';
import { choices, connection, savedModels, toSettings } from './model-catalog.mjs';
import { discoverModels } from '../runtime/model-profile.mjs';
import { openProfileStore } from '../runtime/profile-store.mjs';

const page = new URL('./model/index.html', import.meta.url).href;
const preload = fileURLToPath(new URL('./model/preload.cjs', import.meta.url));
const denied = { error: '请求未获授权。' };

// Only fixed copy and a numeric HTTP status may cross the setup boundary.
function discoveryMessage(error) {
  switch (error.message) {
    case 'DISCOVERY_ADDRESS': return '地址无效，未发送请求。请用 HTTPS 或 http://localhost:端口/v1，路径须为 /v1。';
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

export function modelBridge({ ipcMain, WebContentsView, dialog, shell }, win, url, root, registry, topics) {
  const wc = win.webContents;
  const entries = new Map();
  let setup, storage, switching;
  const filesFor = id => agentFiles(root, id, () => registry.listAgents().find(row => row.id === id).name);
  const settings = () => storage ??= openProfileStore(root);
  function executorFor({ scope, agentId, id }) {
    const search = webSearch({
      key: process.env.THREADFOLD_BRAVE_SEARCH_KEY,
      async approve(query) {
        const identity = model.identity;
        const valid = () => identity && !identity.aborted && identity === model.identity && model.state().online &&
          !wc.isDestroyed() && wc.getURL() === url && entries.get(scope)?.model === model;
        if (!valid()) return false;
        const topic = (await registry.select(agentId, id))?.name;
        if (!topic || !valid()) return false;
        const answer = await dialog.showMessageBox(win, {
          type: 'question', buttons: ['取消', '仅允许这一次'], defaultId: 0, cancelId: 0,
          message: '将以下搜索词发送给 Brave Search？',
          detail: `${JSON.stringify(query)}\n\n话题：${topic}\n摘要将发给 ${model.config.modelId}。搜索可能计费，请勿发送隐私信息。`,
        });
        return answer.response === 1 && valid();
      },
    });
    const model = createTopicModel(state => {
      if (!wc.isDestroyed() && wc.getURL() === url) wc.send('fold:mode', { scope, ...state });
    }, search);
    entries.set(scope, { agentId, id, model });
    return { bindRun: model.bindRun };
  }
  function revoke(scope) {
    const { model } = entries.get(scope);
    entries.get(scope).models = null;
    model.revoke();
  }
  function detach() {
    if (!setup) return;
    const view = setup;
    setup = undefined;
    ipcMain.removeHandler('fold:setup');
    if (!win.isDestroyed()) win.contentView.removeChildView(view);
    view.webContents.close();
  }
  function reset() {
    switching?.abort();
    detach();
    for (const scope of entries.keys()) revoke(scope);
  }
  wc.on('render-process-gone', reset);
  wc.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) reset();
  });
  win.once('closed', () => {
    reset();
    ipcMain.removeHandler('fold:configure');
    ipcMain.removeListener('fold:panel', layout);
    ipcMain.removeHandler('fold:select-model');
    ipcMain.removeHandler('fold:catalog');
    ipcMain.removeHandler('fold:switch');
  });

  ipcMain.handle('fold:select-model', (event, scope, online) => {
    if (!trusted(event, wc, url) || setup || switching || typeof online !== 'boolean') return denied;
    const entry = entries.get(scope);
    if (!entry?.model.config) return denied;
    if (topics.get(scope).activeRunId) return { error: '请等当前消息处理完毕后再切换模型。' };
    entry.model.select(online);
    return { ok: true };
  });

  const busyError = { error: '请等当前消息处理完毕后再切换模型。' };
  async function activate(scope, { profile, models }, signal, valid, save) {
    const entry = entries.get(scope);
    const { agentId, id, model } = entry;
    const { modelId, baseUrl } = profile.config;
    let accepted = false;
    try {
      if (topics.get(scope).activeRunId) return busyError;
      const agent = registry.listAgents().find(row => row.id === agentId).name;
      const topic = registry.select(agentId, id).name;
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', message: '允许向 ' + baseUrl + ' 发送消息？',
        detail: '模型：' + modelId + '\n话题：' + agent + ' · ' + topic +
          '\n仅发送授权后的在线对话与该角色 system.md 的最新内容。不会带入之前的历史或文件权限。' +
          '\n密钥仅在本次运行中保留，其他话题使用前仍须确认。',
        buttons: ['取消', '允许本话题使用'], defaultId: 0, cancelId: 0,
      });
      if (response !== 1 || !valid()) return { error: '已取消，当前模型未变。' };
      const prompt = await filesFor(agentId);
      await prompt.snapshot(signal);
      if (!valid()) return denied;
      if (save) await save();
      if (!valid() || signal.aborted) return denied;
      if (topics.get(scope).activeRunId) return busyError;
      model.activate(profile, prompt);
      entry.models = models;
      accepted = true;
      return { ok: true };
    } finally {
      if (!accepted) profile.revoke();
    }
  }
  ipcMain.handle('fold:catalog', (event, scope) => {
    if (!trusted(event, wc, url) || setup || !entries.has(scope)) return denied;
    return { rows: choices(entries, entries.get(scope)) };
  });
  ipcMain.handle('fold:switch', async (event, scope, token) => {
    if (!trusted(event, wc, url) || switching || setup || !entries.has(scope)) return denied;
    const source = [...entries.values()].find(item => item.models?.has(token));
    if (!source) return denied;
    const models = source.models;
    const controller = switching = new AbortController();
    const valid = () => !controller.signal.aborted && source.models === models && trusted(event, wc, url);
    try {
      const profile = models.get(token).issue();
      return await activate(scope, { profile, models }, controller.signal, valid);
    } catch { return { error: '切换失败，请检查角色目录和连接。' }; }
    finally { switching = undefined; }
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
    setup.setBounds({ x, y, width, height });
    setup.setVisible(true);
    setup.webContents.send('fold:appearance', dark);
  }
  ipcMain.on('fold:panel', layout);
  ipcMain.handle('fold:configure', async (event, scope) => {
    if (!trusted(event, wc, url) || !entries.has(scope) || setup || switching) return denied;
    const { model, agentId, id } = entries.get(scope);
    const topic = registry.select(agentId, id).name;
    const agent = registry.listAgents().find(item => item.id === agentId).name;
    const child = setup = new WebContentsView({
      webPreferences: { preload, partition: 'model-setup', sandbox: true, contextIsolation: true,
        nodeIntegration: false, spellcheck: false, devTools: false },
    });
    child.setBackgroundColor('#00000000');
    child.setVisible(false);
    win.contentView.addChildView(child);
    const frame = child.webContents;
    frame.setWindowOpenHandler(() => ({ action: 'deny' }));
    frame.on('will-navigate', event => event.preventDefault());
    const allowed = new Set([page, new URL('form.mjs', page).href, new URL('form.css', page).href]);
    frame.session.webRequest.onBeforeRequest(({ url }, reply) => reply({ cancel: !allowed.has(url) }));
    frame.session.setPermissionRequestHandler((_, __, reply) => reply(false));
    let busy = false;
    const lifetime = new AbortController();
    frame.once('destroyed', () => {
      lifetime.abort();
    });
    frame.once('render-process-gone', () => { if (setup === child) detach(); });

    ipcMain.handle('fold:setup', async (event, request) => {
      if (setup !== child || !trusted(event, frame, page) || busy || !request ||
          typeof request.op !== 'string' || Object.keys(request).length !== ({ apply: 5, discover: 3, allowVcp: 4 }[request.op] ?? 1)) return denied;
      busy = true;
      try {
        switch (request.op) {
          case 'init': {
            const current = model.config;
            const saved = await (await settings()).load();
            const config = current ?? saved?.config ?? null;
            return { topic, agent, config, saved: savedModels(saved), active: !!current, sources: model.sources() };
          }
          case 'allowVcp': case 'forget': {
            const identity = model.identity;
            if (!identity) return denied;
            const session = topics.get(scope);
            const { baseUrl, modelId } = model.config;
            const target = agent + ' · ' + topic + '\n' + baseUrl + ' · ' + modelId;
            const valid = () => setup === child && !identity.aborted && !lifetime.signal.aborted;
            if (request.op === 'forget') {
              const { response } = await dialog.showMessageBox(win, {
                type: 'question', message: '隔离这个话题的旧上下文？',
                detail: target + '\n停止正在生成的在线回答，撤销记忆和笔记权限。之后只发送新对话与角色指令。保留本机记录，不删除原始资料，也不能收回已发送的内容。',
                buttons: ['取消', '隔离旧上下文'], defaultId: 0, cancelId: 0,
              });
              if (!valid()) return denied;
              if (response === 1) model.forget(identity);
              return { sources: model.sources(), isolated: response === 1 };
            }
            if (session.activeRunId || model.sources().memory) return denied;
            const { port, diary, token } = request;
            const source = createVcpMemory({ port, diary, token });
            let accepted = false;
            try {
              const { response } = await dialog.showMessageBox(win, {
                type: 'question', message: '允许每轮在线提问查询本机 VCP 日记？',
                detail: target + '\n只读服务：http://127.0.0.1:' + port + '/v1/memory/search\n日记库：' + diary +
                  '\n本轮提问会发送给 VCP，可能经其配置的嵌入或重排服务处理。最多将 3 条、共 8 KiB 的命中内容发给当前模型。本应用只在授权期间保留只读令牌。',
                buttons: ['取消', '授权本话题'], defaultId: 0, cancelId: 0,
              });
              if (!valid() || session.activeRunId) return denied;
              if (response === 1) {
                model.setSource(identity, 'memory', source);
                accepted = true;
              }
              return { sources: model.sources() };
            } finally {
              if (!accepted) source.revoke();
            }
          }
          case 'allowNote': case 'denyNote': case 'allowRecall': case 'denyRecall': {
            const identity = model.identity;
            if (!identity || setup !== child) return denied;
            const kind = request.op.endsWith('Note') ? 'tools' : 'memory';
            const allow = request.op.startsWith('allow');
            const session = topics.get(scope);
            if (allow) {
              if (model.sources()[kind] || session.activeRunId) return denied;
              const { baseUrl, modelId } = model.config;
              const signal = AbortSignal.any([identity, lifetime.signal]);
              const value = await approveNote(win, dialog, `${agent} · ${topic}`, `${baseUrl} · ${modelId}`, signal, kind);
              if (setup !== child || signal.aborted || session.activeRunId) return denied;
              if (value) model.setSource(identity, kind, value);
            } else if (model.sources()[kind]) {
              model.setSource(identity, kind, null);
            }
            return { sources: model.sources() };
          }
          case 'clear':
            await (await settings()).clear();
            return { ok: true };
          case 'folder': {
            const folder = await (await filesFor(agentId)).check();
            if (setup !== child) return denied;
            return await shell.openPath(folder) ? { error: '无法打开角色目录。' } : { ok: true };
          }
          case 'close': wc.send('fold:close-preferences'); return { ok: true };
          case 'offline': revoke(scope); return { ok: true };
          case 'discover': {
            const ids = await discoverModels(request.baseUrl, request.key, lifetime.signal);
            return setup === child ? { ids } : denied;
          }
          case 'apply': {
            if (typeof request.remember !== 'boolean') return denied;
            const store = await settings();
            const previous = await store.load();
            if (setup !== child) return denied;
            const grant = connection(request.config, request.key, request.ids, previous);
            const save = request.remember ? () => store.save(toSettings(previous, grant.profile.config,
              [...grant.models.values()].map(row => row.config))) : null;
            return await activate(scope, grant, lifetime.signal, () => setup === child, save);
          }
          default: return denied;
        }
      } catch (error) {
        if (request.op === 'discover') return { error: discoveryMessage(error) };
        if (error.message === 'INVALID_SOURCE') return { error: '请检查本机端口、单个日记库名和只读令牌。' };
        if (error.message === 'CATALOG_LIMIT') return { error: '已存模型过多，请先整理列表。' };
        if (error.message === 'INVALID_PROFILE') return { error: '请检查地址（须以 /v1 结尾）、模型 ID、密钥与参数。' };
        if (/^(INVALID_AGENT|INVALID_PROMPT|PROMPT_)/.test(error.message)) return { error: '请检查角色目录中的 system.md。' };
        if (request.op === 'init') storage = undefined;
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
