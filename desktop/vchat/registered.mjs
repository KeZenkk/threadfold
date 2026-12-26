export function registeredFold(fold, registry, topics) {

  const opened = new Set();
  return {
    ...fold,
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
