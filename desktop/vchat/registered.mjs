export function registeredFold(fold, registry, topics) {
  const byScope = new Map(topics.map(t => [t.scope, t]));
  const opened = new Set();
  return {
    ...fold,
    async snapshot(scope, revision) {
      if (!opened.has(scope)) {
        const topic = byScope.get(scope);
        if (!topic) throw new Error('Unknown topic');
        const result = await registry.select(topic.agentId, topic.id);
        if (result?.error || result?.scope !== scope) throw new Error('Topic unavailable');
        opened.add(scope);
      }
      return fold.snapshot(scope, revision);
    },
  };
}
