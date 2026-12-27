import { types } from 'node:util';

const REQUIRED_KEYS = ['baseUrl', 'modelId', 'contextWindow'];
const ALLOWED_KEYS = new Set([...REQUIRED_KEYS, 'temperature', 'maxTokens']);
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const BASE_URL_RE = /^([Hh][Tt][Tt][Pp][Ss]?):\/\/(\[[0-9a-fA-F:.]+\]|[^/:]+)(?::([1-9][0-9]{0,4}))?(\/v1\/?)$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function invalidProfile() {
  throw new Error('INVALID_PROFILE');
}

function forbidden() {
  throw new Error('FORBIDDEN');
}

function readPlainConfig(input) {
  if (input === null || typeof input !== 'object' || types.isProxy(input)) invalidProfile();
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) invalidProfile();
  const values = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || !ALLOWED_KEYS.has(key)) invalidProfile();
    const desc = Object.getOwnPropertyDescriptor(input, key);
    if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value') ||
        Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set')) {
      invalidProfile();
    }
    values[key] = desc.value;
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(values, key)) invalidProfile();
  }
  return values;
}

function normalizeBaseUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) invalidProfile();
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f || raw[i] === '\\' || raw[i] === '@' ||
        raw[i] === '%' || raw[i] === '?' || raw[i] === '#') {
      invalidProfile();
    }
  }
  const match = BASE_URL_RE.exec(raw);
  if (!match) invalidProfile();
  const [, rawScheme, rawHost, rawPort] = match;
  const scheme = rawScheme.toLowerCase();
  if (rawPort !== undefined) {
    const port = Number(rawPort);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) invalidProfile();
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    invalidProfile();
  }
  if (parsed.protocol !== `${scheme}:` || parsed.username !== '' || parsed.password !== '' ||
      parsed.search !== '' || parsed.hash !== '' ||
      (parsed.pathname !== '/v1' && parsed.pathname !== '/v1/')) {
    invalidProfile();
  }
  const hostLower = rawHost.toLowerCase();
  if (parsed.hostname !== hostLower) invalidProfile();
  if (scheme === 'http') {
    // localhost is an input alias only. Pin the actual destination; never resolve the name.
    if (rawPort === undefined || (hostLower !== '127.0.0.1' && hostLower !== 'localhost')) invalidProfile();
    return `http://127.0.0.1:${rawPort}/v1`;
  }
  if (!rawHost.startsWith('[') && (hostLower.length > 253 || !HOST_LABEL_RE.test(hostLower))) {
    invalidProfile();
  }
  return `${parsed.origin}/v1`;
}

export function validateModelId(value) {
  if (typeof value !== 'string' || !MODEL_ID_RE.test(value)) invalidProfile();
  return value;
}

function tokenCount(value, min) {
  if (!Number.isSafeInteger(value) || value < min) {
    invalidProfile();
  }
  return value;
}

function validateTemperature(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 2) {
    invalidProfile();
  }
  return Object.is(value, -0) ? 0 : value;
}

function validateApiKey(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 4096) invalidProfile();
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) invalidProfile();
  }
  return value;
}

// Discovery never receives a chat grant or a message body. No credential redirects.
export async function discoverModels(base, key, caller) {
  let url, token;
  try { url = normalizeBaseUrl(base) + '/models'; }
  catch { throw new Error('DISCOVERY_ADDRESS'); }
  try { token = validateApiKey(key); }
  catch { throw new Error('DISCOVERY_KEY'); }
  const signal = AbortSignal.any([caller, AbortSignal.timeout(8000)]);
  const response = await fetch(url, { signal, redirect: 'error', cache: 'no-store',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`DISCOVERY_HTTP_${response.status}`);
  }
  if (!response.body) throw new Error('DISCOVERY_FORMAT');
  const parts = [];
  let size = 0;
  for await (const bytes of response.body) {
    if ((size += bytes.length) > 1024 * 1024) throw new Error('DISCOVERY_SIZE');
    parts.push(bytes);
  }
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))); }
  catch { throw new Error('DISCOVERY_FORMAT'); }
  if (!Array.isArray(payload?.data)) throw new Error('DISCOVERY_FORMAT');
  const ids = new Set();
  for (const row of payload.data) {
    if (typeof row?.id === 'string' && MODEL_ID_RE.test(row.id) && !row.id.includes(key)) ids.add(row.id);
    if (ids.size === 512) break;
  }
  if (!ids.size) throw new Error('DISCOVERY_EMPTY');
  return [...ids];
}

// Keep the controller private and the profile's public three-key contract intact.
const revocations = new WeakMap();
export const profileRevocation = profile => revocations.get(profile);

// Trusted main-process configuration and in-memory credential holder.
export function createModelProfile(config, apiKey) {
  const values = readPlainConfig(config);
  const baseUrl = normalizeBaseUrl(values.baseUrl);
  const modelId = validateModelId(values.modelId);
  const contextWindow = tokenCount(values.contextWindow, 256);
  // Validate legacy v1/v2 profiles without carrying the retired output cap forward.
  if (Object.hasOwn(values, 'maxTokens') && tokenCount(values.maxTokens, 1) >= contextWindow) invalidProfile();

  const normalized = { baseUrl, modelId, contextWindow };
  if (Object.hasOwn(values, 'temperature') && values.temperature !== undefined) {
    normalized.temperature = validateTemperature(values.temperature);
  }

  let authHeader = `Bearer ${validateApiKey(apiKey)}`;
  apiKey = undefined;

  const frozenConfig = Object.freeze(normalized);
  const endpoint = `${baseUrl}/chat/completions`;

  function authorize(url) {
    if (authHeader === null || typeof url !== 'string' || url !== endpoint) forbidden();
    return authHeader;
  }

  const controller = new AbortController();
  function revoke() {
    authHeader = null;
    controller.abort();
  }

  const profile = Object.freeze({
    config: frozenConfig,
    authorize: Object.freeze(authorize),
    revoke: Object.freeze(revoke),
  });
  revocations.set(profile, controller.signal);
  return profile;
}