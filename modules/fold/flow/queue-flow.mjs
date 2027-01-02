import { randomUUID } from 'node:crypto';
import { flowPack } from './flow-pack.mjs';
import { stagePort } from './stage.mjs';
export function queueFlow({ router, topic, onTool, auto = false, ...clock }) {
  let current;
  const remember = (id, tool) => {
    if (tool) current = { id, tool };
    return tool;
  };
  const target = structuredClone(topic),
    key = JSON.stringify([target.ownerId, target.topicId]);
  const port = stagePort({
    ...clock,
    async wake(k, next, signal, bind) {
      if (signal.aborted) return;
      const id = 'flow_' + randomUUID();
      let admitted = false;
      const result = await router.deliver(
        {
          topic: target,
          trigger: 'reply',
          message: {
            role: 'assistant',
            name: 'Flow',
            id,
            content: '自动续接',
            _metadata: { createdBy: 'flow' },
          },
          prompt: next,
        },
        signal,
        (runId) => {
          const tool = bind(runId);
          if (!tool) throw Error('FLOW_STALE');
          remember(runId, tool);
          current.wake = true;
          admitted = true;
          onTool?.(runId, tool);
        },
      );
      if (result?.error === 'BUSY' || result?.code === 'BUSY') throw Error('FLOW_BUSY');
      if (signal.aborted || !result?.success || result.replayed || result.queued)
        throw Error('FLOW_NOT_ADMITTED');
      if (!admitted) throw Error('FLOW_NOT_BOUND');
    },
  });
  const cancel = () => {
    current = null;
    port.cancel(key);
  };
  const detach = router.watchFlow?.(target, () => port.hold(key));
  return {
    refresh: port.refresh,
    join: (id) => remember(id, port.join(key, id)),
    inspect: () => port.inspect(key),
    pause: () => port.pause(key),
    resume: () => port.resume(key),
    paused: () => port.paused(key),
    active: () => port.active(key),
    start: (id) => remember(id, port.enable(key, id)),
    packForRun: (id) =>
      port.active(key) && current?.tool.valid() && current.id === id
        ? flowPack(current.tool, { auto, wake: current.wake === true, runId: id })
        : undefined,
    settle(id, phase, failure) {
      if (current?.id === id) current = null;
      port.settle(key, { id, phase, failure });
    },
    cancel,
    close() {
      current = null;
      detach?.();
      port.close();
    },
  };
}
