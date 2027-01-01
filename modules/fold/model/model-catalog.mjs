// Public settings only. A saved model is not a grant. Never widen the approved IDs.
export function modelConfigs(config, saved) {
  const ids = config.modelIds ?? [config.modelId];
  const known = new Map();
  if (saved?.models) {
    for (const row of [...saved.models, saved.config]) {
      if (row.baseUrl === config.baseUrl) known.set(row.modelId, row);
    }
  }
  return new Map(ids.map(id => {
    if (id === config.modelId) return [id, config];
    const row = known.get(id) ?? config;
    return [id, Object.freeze({ ...row, modelId: id, modelIds: ids })];
  }));
}
