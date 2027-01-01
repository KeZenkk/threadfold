import { setTimeout as delay } from 'node:timers/promises';

// Local synthetic pilot only. No caller-defined endpoints, paths or executors.
export function sampleReader() {
  let count = 0;
  const reader = {
    name: 'fold_sample', description: 'Read one synthetic sample. No side effects.',
    parameters: { type: 'object', additionalProperties: false, required: ['key'],
      properties: { key: { type: 'string', enum: ['blue', 'amber', 'missing', 'slow'] } } },
    async read({ key }, signal) {
      signal.throwIfAborted();
      count++;
      if (key === 'missing') throw Error('S6_PRIVATE_DIAGNOSTIC');
      if (key === 'slow') await delay(10000, undefined, { signal });
      const value = { blue: 'S6_BLUE_41', amber: 'S6_AMBER_73', slow: 'S6_SLOW_19' }[key];
      if (!value) throw Error('INVALID_SAMPLE');
      return value;
    },
  };
  return { reader, count: () => count };
}
