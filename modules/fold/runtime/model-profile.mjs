import { types } from 'node:util';
import { ownData, plainKeys } from './own-data.mjs';

const REQUIRED_KEYS = ['baseUrl', 'modelId', 'contextWindow'];
const ALLOWED_KEYS = new Set([...REQUIRED_KEYS, 'temperature', 'maxTokens', 'modelIds', 'reasoningEffort']);
const MODEL_ID_RE = /^[^\s\p{Cc}](?:[^\p{Cc}]{0,126}[^\s\p{Cc}])?$/u;
const BASE_URL_RE = /^([Hh][Tt][Tt][Pp][Ss]?):\/\/(\[[0-9a-fA-F:.]+\]|[^/:]+)(?::([1-9][0-9]{0,4}))?(\/v1\/?)$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function invalidProfile() {
  throw new Error('INVALID_PROFILE');
}

function forbidden() {
  throw new Error('FORBIDDEN');
}

function readPlainConfig(input) {
  const values = Object.create(null);
  for (const key of plainKeys(input, 'INVALID_PROFILE')) {
    if (typeof key !== 'string' || !ALLOWED_KEYS.has(key)) invalidProfile();
    values[key] = ownData(input, key, 'INVALID_PROFILE');
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(values, key)) invalidProfile();
  }
  return values;
}

export function normalizeBaseUrl(raw) {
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

export function isModelId(value) {
  return typeof value === 'string' && MODEL_ID_RE.test(value);
}

export function validateModelId(value) {
  if (!isModelId(value)) invalidProfile();
  return value;
}

function snapshotModelIds(value, modelId) {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    invalidProfile();
  }
  // Only the dense own indices and the array's length are allowed.
  if (Reflect.ownKeys(value).length !== value.length + 1) invalidProfile();
  const ids = new Set();
  for (let i = 0; i < value.length; i++) {
    const id = validateModelId(ownData(value, i, 'INVALID_PROFILE'));
    if (ids.has(id)) invalidProfile();
    ids.add(id);
  }
  if (!ids.has(modelId)) invalidProfile();
  return Object.freeze([...ids]);
}

export function validateReasoningEffort(value) {
  if (value !== 'low' && value !== 'medium' && value !== 'high') invalidProfile();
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

export function validateApiKey(value) {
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
    if (isModelId(row?.id) && !row.id.includes(key)) ids.add(row.id);
    if (ids.size === 512) break;
  }
  if (!ids.size) throw new Error('DISCOVERY_EMPTY');
  return [...ids];
}

// Keep the controller private and the profile's public three-key contract intact.
const revocations = new WeakMap();
export function modelEndpoint({config, responses, nativeApi, nativeStream}) {
  if (nativeApi === 'anthropic') return config.baseUrl + '/messages';
  if (nativeApi === 'gemini') {
    const model = config.modelId.replace(/^models\//,'');
    if (!model || model.split('/').some(s => !s || s === '.' || s === '..')) invalidProfile();
    const verb = nativeStream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    return new URL(config.baseUrl).origin + '/v1beta/models/' + encodeURIComponent(model) + ':' + verb;
  }
  return config.baseUrl + (responses === true ? '/responses' : '/chat/completions');
}
// Model variants share the same credential closure, not the same config object.
export const profileRevocation = profile => revocations.get(profile.authorize);

// Trusted main-process configuration and in-memory credential holder.
export function createModelProfile(config, apiKey, permission) {
  const values = readPlainConfig(config);
  const baseUrl = normalizeBaseUrl(values.baseUrl);
  const modelId = validateModelId(values.modelId);
  const contextWindow = tokenCount(values.contextWindow, 256);
  // Validate legacy v1/v2 profiles without carrying the retired output cap forward.
  if (Object.hasOwn(values, 'maxTokens') && tokenCount(values.maxTokens, 1) >= contextWindow) invalidProfile();

  const normalized = { baseUrl, modelId, contextWindow };
  if (Object.hasOwn(values, 'modelIds')) normalized.modelIds = snapshotModelIds(values.modelIds, modelId);
  if (Object.hasOwn(values, 'reasoningEffort')) {
    normalized.reasoningEffort = validateReasoningEffort(values.reasoningEffort);
  }
  if (Object.hasOwn(values, 'temperature') && values.temperature !== undefined) {
    normalized.temperature = validateTemperature(values.temperature);
  }

  let authHeader = `Bearer ${validateApiKey(apiKey)}`;
  apiKey = undefined;

  const frozenConfig = Object.freeze(normalized);
  const responses = Object.hasOwn(permission ?? {}, 'responses') && permission.responses === true;
  const nativeApi = Object.hasOwn(permission ?? {},'nativeApi') ? permission.nativeApi : undefined;
  if (nativeApi !== undefined && (!['gemini','anthropic'].includes(nativeApi) || responses || permission.interrupt || typeof permission.nativeStream !== 'boolean')) invalidProfile();
  const route = nativeApi ? {nativeApi,nativeStream:permission.nativeStream} : {};
  const endpoint = modelEndpoint({config:frozenConfig,responses,...route});
  const control = permission && Object.hasOwn(permission, 'interrupt') && permission.interrupt === true
    ? `${baseUrl}/interrupt` : null;

  function authorize(url) {
    if (authHeader === null || typeof url !== 'string' || (url !== endpoint && url !== control)) forbidden();
    return authHeader;
  }

  const controller = new AbortController();
  function revoke() {
    authHeader = null;
    controller.abort();
  }

  const profile = Object.freeze({
    config: frozenConfig,
    ...(responses ? {responses:true} : {}), ...route,
    authorize: Object.freeze(authorize),
    revoke: Object.freeze(revoke),
  });
  revocations.set(authorize, controller.signal);
  return profile;
}