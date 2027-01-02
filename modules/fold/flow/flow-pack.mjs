import { adaptive, guide } from '../runtime/adaptive.mjs';
export function flowPack(tool, { auto = false, wake = false, runId } = {}) {
  if (tool?.name !== 'flow_plan' || typeof tool.execute !== 'function') throw Error('INVALID_FLOW_TOOL');
  return {
    isWakeFor: (id) => wake === true && typeof runId === 'string' && !!runId && id === runId,
    id: 'flow',
    version: '3',
    loaded: true,
    manual: tool.description + ' ' + guide,
    adaptive: adaptive(tool),
    readers: [
      {
        name: tool.name,
        description: tool.description + guide,
        parameters: tool.parameters,
        pi: true,
        read: (args, signal, id) => tool.execute(id, args, signal),
      },
    ],
  };
}
