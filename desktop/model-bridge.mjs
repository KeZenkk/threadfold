import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTopicModel } from './topic-model.mjs';
import { approveNote } from './note-tool.mjs';
import { fromMainFrame as trusted } from '../runtime/ipc.cjs';
import { createModelProfile } from '../runtime/model-profile.mjs';
import { openProfileStore } from '../runtime/profile-store.mjs';
import { openVcpResources } from '../runtime/adapters/vcp-resources.mjs';
import { createPrompt } from '../runtime/prompt/template.mjs';

const page = new URL('./model/index.html', import.meta.url).href;
const preload = fileURLToPath(new URL('./model/preload.cjs', import.meta.url));
const denied = { error: '请求未获授权。' };

// Only paths returned by the native picker can become template resources.
function selectedFiles(previous, paths) {
  const root = previous?.root ?? dirname(dirname(paths[0]));
  const files = { ...previous?.files };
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
  return { root, files, aliases };
}

export function modelBridge({ ipcMain, WebContentsView, dialog }, win, url, root, registry, topics) {
  const wc = win.webContents;
  const entries = new Map();
  let setup, storage;
  const settings = () => storage ??= openProfileStore(root);
  function executorFor({ scope, agentId, id }) {
    const model = createTopicModel(state => {
      if (!wc.isDestroyed() && wc.getURL() === url) wc.send('fold:mode', { scope, ...state });
    });
    entries.set(scope, { agentId, id, model });
    return model.execute;
  }
  function revoke(scope) {
    const { model } = entries.get(scope);
    const session = topics.get(scope);
    if (model.state().online && session.activeRunId) session.stop(session.activeRunId);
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
  });

  ipcMain.handle('fold:select-model', (event, scope, online) => {
    if (!trusted(event, wc, url) || setup || typeof online !== 'boolean') return denied;
    const entry = entries.get(scope);
    if (!entry?.model.config) return denied;
    if (topics.get(scope).activeRunId) return { error: '请等当前消息处理完毕后再切换模型。' };
    entry.model.select(online);
    return { ok: true };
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
    if (!trusted(event, wc, url) || !entries.has(scope) || setup) return denied;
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
    let selection, busy = false;
    const lifetime = new AbortController();
    frame.once('destroyed', () => {
      lifetime.abort();
      selection?.grant.revoke();
    });
    frame.once('render-process-gone', () => { if (setup === child) detach(); });

    async function apply({ config, key, system, remember }) {
      if (typeof system !== 'string' || typeof remember !== 'boolean') return denied;
      const profile = createModelProfile(config, key);
      let accepted = false;
      try {
        const { modelId, baseUrl } = profile.config;
        const { response } = await dialog.showMessageBox(win, {
          type: 'question', message: `允许向 ${baseUrl} 发送消息？`,
          detail: `模型：${modelId}\n话题：${agent} · ${topic}\n仅限本次授权后的新对话和系统模板。` +
            (selection ? `\n按引用读取所选本地文件的最新内容：${Object.keys(selection.files).join('、')}` : ''),
          buttons: ['取消', '允许本话题使用'], defaultId: 0, cancelId: 0,
        });
        if (response !== 1 || setup !== child) return { error: '已取消，当前模型未变。' };
        const resources = selection?.grant;
        const prompt = system.trim() ? createPrompt({ system, resources }) : undefined;
        if (remember) await (await settings()).save({ config: profile.config, aliases: [] });
        if (setup !== child) return denied;
        if (topics.get(scope).activeRunId) return { error: '请等当前消息处理完毕后再切换模型。' };
        model.activate(profile, prompt, resources);
        selection = undefined; // The topic now owns the resource grant.
        accepted = true;
        return { ok: true };
      } finally {
        if (!accepted) profile.revoke();
      }
    }

    ipcMain.handle('fold:setup', async (event, request) => {
      if (!trusted(event, frame, page) || busy || !request ||
          Object.keys(request).length !== (request.op === 'apply' ? 5 : 1)) return denied;
      busy = true;
      try {
        switch (request.op) {
          case 'init': {
            const current = model.config;
            const config = current ?? (await (await settings()).load())?.config ?? null;
            return { topic, agent, config, active: !!current, sources: model.sources() };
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
              if (model.state().online && session.activeRunId) session.stop(session.activeRunId);
              model.setSource(identity, kind, null);
            }
            return { sources: model.sources() };
          }
          case 'clear':
            await (await settings()).clear();
            return { ok: true };
          case 'files': {
            const { canceled, filePaths } = await dialog.showOpenDialog(win, {
              title: '选择同一本地目录下 Agent 或 TVStxt 中的文件', properties: ['openFile', 'multiSelections'],
              filters: [{ name: 'VCP 文本', extensions: ['txt'] }],
            });
            if (canceled) return { aliases: [] };
            const next = selectedFiles(selection, filePaths);
            next.grant = await openVcpResources({ root: next.root, files: next.files });
            if (setup !== child) { next.grant.revoke(); return denied; }
            selection?.grant.revoke();
            selection = next;
            return { aliases: next.aliases };
          }
          case 'close': wc.send('fold:close-preferences'); return { ok: true };
          case 'offline': revoke(scope); return { ok: true };
          case 'apply': return await apply(request);
          default: return denied;
        }
      } catch (error) {
        if (error.message === 'INVALID_PROFILE') return { error: '请检查地址（须以 /v1 结尾）、模型 ID、密钥与参数。' };
        if (error.message === 'INVALID_RESOURCES') return { error: '请选择同一根目录下 Agent 或 TVStxt 内的有效文件，别名不能冲突。' };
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
