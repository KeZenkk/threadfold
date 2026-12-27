import { randomUUID } from 'node:crypto';
import { createModelProfile, validateModelId } from '../runtime/model-profile.mjs';

export const modelKey = config => `${config.baseUrl} ${config.modelId}`;

export function savedModels(saved) {
  return saved ? [saved.config, ...(saved.models ?? [])] : [];
}

export function toSettings(previous, config, candidates) {
  const unique = new Map();
  for (const item of [config, ...savedModels(previous), ...candidates]) {
    const key = modelKey(item);
    if (!unique.has(key)) unique.set(key, item);
  }
  unique.delete(modelKey(config));
  if (unique.size > 128) throw new Error('CATALOG_LIMIT');
  return { config, aliases: previous?.aliases ?? [], models: [...unique.values()] };
}

// Only main holds these factories. A connection vanishes with its last topic grant.
export function connection(config, key, ids, saved) {
  if (!Array.isArray(ids) || ids.length > 128) throw new Error('INVALID_PROFILE');
  const profile = createModelProfile(config, key);
  try {
    const base = profile.config;
    const known = new Map(savedModels(saved).map(m => [modelKey(m), m]));
    const models = new Map();
    for (const id of new Set([base.modelId, ...ids])) {
      const item = { ...base, modelId: validateModelId(id) };
      const settings = id === base.modelId ? base : known.get(modelKey(item)) ?? Object.freeze(item);
      const token = randomUUID();
      models.set(token, { config: settings, issue: () => createModelProfile(settings, key) });
    }
    return { profile, models };
  } catch (error) {
    profile.revoke();
    throw error;
  }
}

export function choices(entries, current) {
  const seen = new Set();
  const rows = [];
  for (const group of new Set([current.models, ...Array.from(entries.values(), item => item.models)])) {
    if (!group) continue;
    for (const [token, { config }] of group) {
      const key = modelKey(config);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ token, modelId: config.modelId, baseUrl: config.baseUrl,
        current: !!current.model.config && key === modelKey(current.model.config) });
    }
  }
  return rows;
}
