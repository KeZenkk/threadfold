import { types } from 'node:util';

// Reject proxies before reflection. Callers own field names, limits and error codes.
export function plainKeys(value, code) {
  if (value !== null && typeof value === 'object' && !types.isProxy(value)) {
    try {
      const proto = Object.getPrototypeOf(value);
      if (proto === Object.prototype || proto === null) return Reflect.ownKeys(value);
    } catch { /* Never expose reflection errors to callers. */ }
  }
  throw new Error(code);
}

// Only after plainKeys or a non-proxy array check; never invoke an accessor.
export function ownData(value, key, code) {
  let desc;
  try { desc = Object.getOwnPropertyDescriptor(value, key); }
  catch { throw new Error(code); }
  if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) throw new Error(code);
  return desc.value;
}
