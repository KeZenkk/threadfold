import { createRequire } from 'node:module';
import { join } from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { isId } from '../runtime/history.mjs';
import { isModelId } from '../runtime/model-profile.mjs';
import { requestPolicy } from '../runtime/request-adapter.mjs';
import { deny, digest } from './model-access.mjs';
import { createModelKeyStore } from './model-keys.mjs';
import {preparePackages} from './pi-packages.mjs';
import { localReaders, preparePi } from './local-plugins.mjs';
import { buildDesktopToolReaders } from './desktop-tools.mjs';

const require = createRequire(import.meta.url);

function resolveSafeStorage(override) {
  if (override) return override;
  try {
    return require('electron')?.safeStorage ?? null;
  } catch {
    return null;
  }
}

function createDesktopFoldEvidence() {
  return Object.freeze({
    begin(runId) {
      const summaries = new Map();
      return {
        thresholdBytes: 1200,
        observe(call, text) {
          const raw = typeof text === 'string' ? text : '';
          const firstLine = raw.split(/\r?\n/)[0]?.slice(0, 120) || 'ok';
          summaries.set(call.id, `${call.name}: ${firstLine} (${Buffer.byteLength(raw)}B)`);
        },
        resolve(group) {
          if (group?.runId !== runId || !Array.isArray(group?.callIds) || !group.callIds.length) return undefined;
          const parts = group.callIds.map(id => summaries.get(id)).filter(Boolean);
          if (parts.length !== group.callIds.length) return undefined;
          return {
            version: 'desktop-fold-v1',
            settled: false,
            summary: `[前序工具结果已折叠: ${parts.join(' | ')}]`,
          };
        },
      };
    },
  });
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
      let activeBraveKey = null;
      return {
        policy,
        desktop: true,
        encryptedKeys: true,
        async select({ address, model, system }) {
          const baseUrl = keyStore.normalizeOriginToBaseUrl(address);
          if (!baseUrl || !isModelId(model)) deny();
          const [storedKey, braveKey] = await Promise.all([
            keyStore.loadByBaseUrl(baseUrl),
            keyStore.loadToolKey('brave-search'),
          ]);
          activeBraveKey = braveKey;
          if (!storedKey || model.includes(storedKey) || (typeof system === 'string' && system.includes(storedKey))) {
            deny();
          }
          const origin = baseUrl.slice(0, -3);
          return {
            origin,
            key: storedKey,
            models: [model],
            keyStamp: digest([origin, storedKey]),
            protocol,
          };
        },
        capabilities() {
          const evidence = createDesktopFoldEvidence();
          return {
            evidence,
            async prepare() {
              const pi = await preparePi(root, pluginRole);
              const packages = await preparePackages(root, pluginRole).catch(() => []);
              return { pi, packages };
            },
            bind(_profile, basePrompt, { pi = [], packages = [] } = {}) {
              const { readers, recallOptional } = buildDesktopToolReaders({
                braveKey: activeBraveKey,
                getNotePaths,
                defaultNotesDir,
                urlFetchOptions: options.urlFetchOptions,
                webSearchOptions: options.webSearchOptions,
              });
              const allReaders = [...readers, ...pi, ...localReaders(root, pluginRole, [...readers, ...pi])];
              const reserved = new Set(allReaders.map(r => r.name));
              const blocked = new Set(packages.filter(r => reserved.has(r.name)).map(r => r.pluginDigest));
              allReaders.push(...packages.filter(r => !blocked.has(r.pluginDigest)));
              return {
                toolStamp: digest(allReaders.map(r => [r.name, r.pluginDigest, r.description, r.parameters])),
                prompt: {
                  signal: basePrompt?.signal,
                  project: basePrompt?.project,
                  async snapshot(signal, user, activity) {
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
                  version: '1',
                  manual: 'Threadfold standalone native tools.',
                  loaded: true,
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
