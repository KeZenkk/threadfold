import { createRequire } from 'node:module';
import { join } from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { isId } from '../runtime/history.mjs';
import { isModelId } from '../runtime/model-profile.mjs';
import { requestPolicy } from '../runtime/request-adapter.mjs';
import { deny, digest } from './model-access.mjs';
import { createModelKeyStore } from './model-keys.mjs';
import {archiveGrant} from '../archive-grant.mjs';
import {loadForge} from './forge-client.mjs';
import {openForgeRun} from './forge-run.mjs';
import {preparePackages} from './pi-packages.mjs';
import { localReaders, preparePi } from './local-plugins.mjs';
import { buildDesktopToolReaders } from './desktop-tools.mjs';
import { loadRiver } from './river.mjs';
import { diaryNames, diaryEntry, retiredDiary } from './diary.mjs';

const require = createRequire(import.meta.url);

import { desktopInk, inkScope } from './desktop-ink.mjs';

function resolveSafeStorage(override) {
  if (override) return override;
  try {
    return require('electron')?.safeStorage ?? null;
  } catch {
    return null;
  }
}

export async function desktopProvider(root, options = {}) {
  const invalid = () => { throw new Error('INVALID_DESKTOP_PROFILE'); };
  const metaFile = join(root, 'daily.json');
  let meta;
  try {
    if (!(await lstat(metaFile)).isFile()) invalid();
    meta = JSON.parse(await readFile(metaFile, 'utf8'));
  } catch {
    invalid();
  }
  const { profileId, serviceId } = meta ?? {};
  if (!isId(profileId) || !isId(serviceId)) invalid();

  const safeStorage = resolveSafeStorage(options.safeStorage);
  const keyStore = createModelKeyStore(root, safeStorage);
  const epoch = 1;
  const stamp = digest(['desktop-v1', profileId, serviceId]);
  const pin = Object.freeze({ profileId, serviceId, epoch, stamp, daily: true, desktop: true });
  const continuity = Object.freeze({ serviceId, epoch, enabled: true });
  const protocol = requestPolicy({ json: true, interrupt: false, maxBytes: 8 * 1024 * 1024 });
  const defaultNotesDir = join(root, 'notes');

  async function getNotePaths() {
    try {
      const raw = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8'));
      return Array.isArray(raw?.networkNotesPaths) ? raw.networkNotesPaths : [];
    } catch {
      return [];
    }
  }

  return Object.freeze({
    pin,
    continuity,
    keyStore,
    issue(topic, owner, id, generation) {
      if (id !== serviceId || generation !== epoch || topic.ownerType !== 'agent') deny();
      // Grants use the desktop role key, never the internal Fold directory UUID.
      const pluginRole = topic.ownerId;
      const policy = digest([stamp, pluginRole, topic.topicId, owner.agentId, owner.topicId]);
      let activeBraveKey = null, activeModelKey;
      return {
        policy,
        desktop: true,
        encryptedKeys: true,
        async select({ address, model, system }) {
          const baseUrl = keyStore.normalizeOriginToBaseUrl(address);
          if (!baseUrl || !isModelId(model)) deny();
          const [storedKey, braveKey, river, forge, archive] = await Promise.all([
            keyStore.loadByBaseUrl(baseUrl),
            keyStore.loadToolKey('brave-search'),
            loadRiver(root, safeStorage, topic.ownerId, {baseUrl, model, system}),
            loadForge(root,topic,{baseUrl,model,system}),
            archiveGrant(root,topic),
          ]);
          activeBraveKey = braveKey;
          activeModelKey = storedKey;
          if (!storedKey || model.includes(storedKey) || (typeof system === 'string' && system.includes(storedKey))) {
            deny();
          }
          const origin = baseUrl.slice(0, -3);
          return {
            origin,
            key: storedKey,
            models: [model],
            river,
            forge, archive,
            ...(options.semanticBatchCompact === true ? { semanticBatchCompact: true } : {}),
            keyStamp: digest([origin, storedKey, ...(river ? [river.stamp] : []), ...(forge?['forge',forge.replayStamp]:[])]),
            protocol: options.retryTransient === true ? {...protocol,retryTransient:true} : protocol,
          };
        },
        capabilities(_config, _system, river, forge, archive) {
          return {
            evidence: {},
            async prepare() {
              const pi = await preparePi(root, pluginRole);
              const packages = await preparePackages(root, pluginRole).catch(() => []);
              return { pi, packages, notePaths: await getNotePaths() };
            },
            bind(_profile, basePrompt, { pi = [], packages = [], notePaths = [] } = {}) {
              const { readers, recallOptional } = buildDesktopToolReaders({
                braveKey: activeBraveKey,
                getNotePaths,
                defaultNotesDir,
                dataRoot: root,
                urlFetchOptions: options.urlFetchOptions,
                webSearchOptions: options.webSearchOptions,
                askUserOptions: options.askUserOptions,
              });
              const rawReaders = [...readers, ...pi, ...localReaders(root, pluginRole, [...readers, ...pi])];
              const diaryReserved = new Set(['flow_plan','fc','vability','project_forge','archive_recall',diaryEntry,...Object.keys(diaryNames),...retiredDiary]);
              const reserved = new Set([...diaryReserved,...rawReaders.map(r => r.name)]);
              const blocked = new Set(packages.filter(r => reserved.has(r.name)).map(r => r.pluginDigest));
              rawReaders.push(...packages.filter(r => !blocked.has(r.pluginDigest)));
              const allReaders = rawReaders.filter(r=>!diaryReserved.has(r.name));
              const extraTools = allReaders.slice(readers.length);
              const extraManual = extraTools.length
                ? `\n已启用扩展工具：${extraTools.map(r => `${r.name}（${r.description}）`).join('；')}。`
                : '';
              const scope = inkScope(topic.topicId, pluginRole);
              _profile.evidence.ink = desktopInk(safeStorage, scope, [activeModelKey, activeBraveKey]);
              return {
                toolStamp: digest([scope, allReaders.map(r => [r.name, r.pluginDigest, r.description, r.parameters])]),
                prompt: {
                  signal: basePrompt?.signal,
                  activityGuidance: options.tavernGuidance === true || process.env.FOLD_TAVERN_GUIDANCE === '1',
                  openFlow: runId => options.flowForTopic?.(topic)?.packForRun?.(runId),
                  project: basePrompt?.project,
                  archive,
                  historyPairs: river?.historyPairs,
                  openProject: forge ? (runId,signal,todo)=>openForgeRun(forge,_profile,runId,signal,todo,{
                    enabled: options.tavernGuidance === true || process.env.FOLD_TAVERN_GUIDANCE === '1',
                    observe: options.observeTavern,
                  }) : undefined,
                  async snapshot(signal, user, activity, history, currentAttachments) {
                    if (river) {
                      await _profile.checkSelection();
                      signal.throwIfAborted();
                      activity?.('正在读取角色与浪潮记忆');
                      return river.snapshot(signal, user, history, !!forge, currentAttachments);
                    }
                    const base = (await basePrompt?.snapshot?.(signal, user, activity)) ?? {};
                    const recalled = await recallOptional(user, signal).catch(() => '');
                    signal.throwIfAborted();
                    return recalled
                      ? { ...base, optional: [base.optional, recalled].filter(Boolean).join('\n\n') }
                      : base;
                  },
                },
                packs: [{
                  id: 'desktop-native',
                  version: '2',
                  manual: `折页原生日常工具：calculator（四则运算 op/a/b）、current_time（宿主当前 UTC 时间）、web_fetch（读取公网 HTTPS 网页 url）${readers.some(r=>r.name==='web_search')?'、web_search（公网搜索 query）':''}、read_note（列出或读取授权本地笔记 name?）、memory_search（关键词检索授权本地笔记 query）、ask_user（拿不准或需用户拍板时弹出桌面单卡片等待选项/文本回复：prompt 必填，可选 title、options 或 option01..option09、placeholder、timeout 默认 1200 秒）。使用 fc({tool:"current_time"}) 或 fc({tool:"ask_user",prompt:"...",options:["方案A","方案B"]}) 等原生调用，不输出文本工具标记。${extraManual}`,
                  readers: allReaders,
                }],
              };
            },
          };
        },
      };
    },
  });
}
