// Directory titles are single-line and use the registry's 128 UTF-16 unit budget.
export function topicTitle(text) {
  const first = text.trim().split(/[\r\n。！？!?]/u, 1)[0].trim() || text.trim();
  return first.slice(0, 128).toWellFormed();
}

export function registeredFold(fold, registry, topics) {

  const opened = new Set();
  return {
    ...fold,
    forget: scope => opened.delete(scope),
    async snapshot(scope, revision) {
      if (!opened.has(scope)) {
        const topic = topics.find(t => t.scope === scope);
        if (!topic) throw new Error('Unknown topic');
        const result = await registry.select(topic.agentId, topic.id);
        if (result?.error || result?.scope !== scope) throw new Error('Topic unavailable');
        opened.add(scope);
      }
      return fold.snapshot(scope, revision);
    },
  };
}
