import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createModelProfile, isModelId, validateModelId, validateReasoningEffort, discoverModels } from '../modules/fold/runtime/model-profile.mjs';

const FAKE_KEY = 'local-fixture-only';
const SENTINEL_KEY = 'fixture-secret-sentinel-9f3a7c!';

function makeConfig(overrides = {}) {
  return {
    baseUrl: 'http://127.0.0.1:18080/v1',
    modelId: 'fixture-chat',
    contextWindow: 32768,
    maxTokens: 512,
    temperature: 0,
    ...overrides,
  };
}

function assertExactError(fn, message) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, `expected Error(${message})`);
  assert.equal(caught.message, message);
  return caught;
}

function assertSync(value, label) {
  assert.notEqual(typeof value?.then, 'function', `${label} must be synchronous`);
}

test('accepts valid loopback and HTTPS profiles, normalizes baseUrl and optional temperature', () => {
  const profile = createModelProfile(makeConfig(), FAKE_KEY);
  assertSync(profile, 'createModelProfile');
  assert.deepEqual(Reflect.ownKeys(profile), ['config', 'authorize', 'revoke']);
  assert.deepEqual(profile.config, {
    baseUrl: 'http://127.0.0.1:18080/v1',
    modelId: 'fixture-chat',
    contextWindow: 32768,
    temperature: 0,
  });
  const header = profile.authorize('http://127.0.0.1:18080/v1/chat/completions');
  assertSync(header, 'authorize');
  assert.equal(header, `Bearer ${FAKE_KEY}`);

  const cases = [
    ['http://127.0.0.1:18080/v1/', 'http://127.0.0.1:18080/v1'],
    ['HTTP://127.0.0.1:80/v1/', 'http://127.0.0.1:80/v1'],
    ['http://localhost:3000/v1', 'http://127.0.0.1:3000/v1'],
    ['HTTP://LOCALHOST:18080/v1/', 'http://127.0.0.1:18080/v1'],
    ['https://api.example.test/v1', 'https://api.example.test/v1'],
    ['HTTPS://API.Example.TEST:8443/v1/', 'https://api.example.test:8443/v1'],
    ['https://api.example.test:443/v1/', 'https://api.example.test/v1'],
    ['https://localhost:8443/v1', 'https://localhost:8443/v1'],
    ['https://127.0.0.1:8443/v1/', 'https://127.0.0.1:8443/v1'],
    ['https://[::1]:8443/v1/', 'https://[::1]:8443/v1'],
    ['https://[2001:DB8::1]/v1', 'https://[2001:db8::1]/v1'],
  ];
  for (const [inputUrl, expectedUrl] of cases) {
    const p = createModelProfile(makeConfig({ baseUrl: inputUrl }), FAKE_KEY);
    assert.equal(p.config.baseUrl, expectedUrl);
    assert.equal(p.authorize(`${expectedUrl}/chat/completions`), `Bearer ${FAKE_KEY}`);
    const reapplied = createModelProfile(p.config, FAKE_KEY);
    assert.deepEqual(reapplied.config, p.config);
  }

  // Omitted and undefined temperature omit the key from normalized config.
  const withoutTemp = createModelProfile({
    baseUrl: 'http://127.0.0.1:18080/v1',
    modelId: 'A',
    contextWindow: 256,
    maxTokens: 255,
  }, 'k');
  assert.deepEqual(Reflect.ownKeys(withoutTemp.config), ['baseUrl', 'modelId', 'contextWindow']);
  assert.equal(Object.hasOwn(withoutTemp.config, 'temperature'), false);

  const undefTemp = createModelProfile(makeConfig({ temperature: undefined }), FAKE_KEY);
  assert.equal(Object.hasOwn(undefTemp.config, 'temperature'), false);

  // Boundary values and null-prototype plain object.
  const negZero = createModelProfile(makeConfig({ temperature: -0 }), FAKE_KEY);
  assert.equal(Object.is(negZero.config.temperature, 0), true);

  const nullProto = Object.assign(Object.create(null), {
    baseUrl: 'https://api.example.test/v1',
    modelId: `0${'a._:/-'.repeat(21)}x`,
    contextWindow: 2_097_152,
    maxTokens: 65_536,
    temperature: 2,
  });
  const maxKey = `${'!~#$%^&*()-_=+[]{}|;:\',.<>?/\\"'}${'k'.repeat(4066)}`;
  assert.equal(nullProto.modelId.length, 128);
  assert.equal(maxKey.length, 4096);
  const boundary = createModelProfile(nullProto, maxKey);
  assert.equal(boundary.config.modelId, nullProto.modelId);
  assert.equal(boundary.config.contextWindow, 2_097_152);
  assert.equal(Object.hasOwn(boundary.config, 'maxTokens'), false);
  assert.equal(boundary.config.temperature, 2);
  const { authorize, revoke } = boundary;
  assert.equal(authorize('https://api.example.test/v1/chat/completions'), `Bearer ${maxKey}`);
  assert.equal(revoke(), undefined);
});

test('model directory preserves order and selection, rejects invalid entries without invoking hooks', () => {
  const modelIds = ['vendor/one', 'fixture-chat', 'model:2'];
  const { config } = createModelProfile(makeConfig({ modelIds, reasoningEffort: 'medium' }), FAKE_KEY);
  modelIds.reverse();
  assert.deepEqual(config.modelIds, ['vendor/one', 'fixture-chat', 'model:2']);
  assert.equal(config.reasoningEffort, 'medium');
  assert.ok(Object.isFrozen(config.modelIds));
  assert.deepEqual(createModelProfile(config, FAKE_KEY).config, config);
  assert.equal(Object.hasOwn(config, 'maxTokens'), false);
  for (const id of config.modelIds) {
    assert.equal(isModelId(id), true);
    assert.equal(validateModelId(id), id);
  }
  let touched = false;
  const touch = () => { touched = true; throw new Error('unexpected read'); };
  const revoked = Proxy.revocable(['fixture-chat'], {});
  revoked.revoke();
  for (const ids of [null, 'fixture-chat', {}, [], ['other'], ['fixture-chat', 'a', 'a'],
    ['fixture-chat', ' bad id'], ['fixture-chat', ''], ['fixture-chat', 1],
    Object.assign(['fixture-chat'], { length: 2 }), Object.assign(['fixture-chat'], { length: 2, extra: 1 }),
    Object.setPrototypeOf(['fixture-chat'], Object.create(Array.prototype)),
    Object.defineProperty(['fixture-chat'], '0', { get: touch }),
    Object.defineProperty(['fixture-chat'], '0', { enumerable: false }),
    Object.defineProperty(['fixture-chat'], 'hidden', { value: 1 }),
    Object.assign(['fixture-chat'], { [Symbol.iterator]: touch }),
    new Proxy(['fixture-chat'], { get: touch, ownKeys: touch, getPrototypeOf: touch }), revoked.proxy,
  ]) assertExactError(() => createModelProfile(makeConfig({ modelIds: ids }), FAKE_KEY), 'INVALID_PROFILE');
  for (const key of ['modelIds', 'reasoningEffort']) {
    const input = Object.defineProperty(makeConfig(), key, { enumerable: true, get: touch });
    assertExactError(() => createModelProfile(input, FAKE_KEY), 'INVALID_PROFILE');
  }
  assert.equal(touched, false);
});

test('reasoning effort accepts exactly the public literals', () => {
  for (const effort of ['low', 'medium', 'high']) assert.equal(validateReasoningEffort(effort), effort);
  for (const reasoningEffort of [undefined, null, false, 1, '', 'none', 'HIGH', 'low ', ['low'], 'xhigh']) {
    assertExactError(() => validateReasoningEffort(reasoningEffort), 'INVALID_PROFILE');
    assertExactError(() => createModelProfile(makeConfig({ reasoningEffort }), FAKE_KEY), 'INVALID_PROFILE');
  }
  assertExactError(() => createModelProfile(makeConfig({ reasoning_effort: 'high' }), FAKE_KEY), 'INVALID_PROFILE');
});

test('discovery pins localhost, filters secrets and exposes only fixed errors', async t => {
  const base = 'http://localhost:18080/v1/';
  const signal = new AbortController().signal;
  const get = () => discoverModels(base, FAKE_KEY, signal);
  let response;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:18080/v1/models');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, `Bearer ${FAKE_KEY}`);
    return response;
  });
  await assert.rejects(discoverModels('http://remote.test/v1', FAKE_KEY, signal), { message: 'DISCOVERY_ADDRESS' });
  await assert.rejects(discoverModels(base, 'bad key', signal), { message: 'DISCOVERY_KEY' });
  response = Response.json({ data: ['ok', 'ok', 'bad id ',  `a-${FAKE_KEY}`, 'b/c'].map(id => ({ id })) });
  assert.deepEqual(await get(), ['ok', 'b/c']);
  for (const [body, error] of [[new Response(FAKE_KEY, { status: 401 }), 'DISCOVERY_HTTP_401'],
    [new Response('{'), 'DISCOVERY_FORMAT'], [Response.json({ data: [] }), 'DISCOVERY_EMPTY'],
    [new Response(' '.repeat(1048577)), 'DISCOVERY_SIZE']]) {
    response = body;
    await assert.rejects(get(), { message: error });
  }
});

test('config and profile are frozen and isolated from caller mutation or target rebinding', () => {
  const input = makeConfig({ baseUrl: 'http://127.0.0.1:18080/v1/' });
  const profile = createModelProfile(input, FAKE_KEY);

  input.baseUrl = 'https://evil.example.test/v1';
  input.modelId = 'tampered';
  input.contextWindow = 999999;
  input.maxTokens = 1;
  input.temperature = 1.5;
  input.extra = true;

  assert.deepEqual(profile.config, {
    baseUrl: 'http://127.0.0.1:18080/v1',
    modelId: 'fixture-chat',
    contextWindow: 32768,
    temperature: 0,
  });
  assert.equal(Object.isFrozen(profile), true);
  assert.equal(Object.isFrozen(profile.config), true);
  assert.equal(Object.isFrozen(profile.authorize), true);
  assert.equal(Object.isFrozen(profile.revoke), true);

  assert.throws(() => { profile.config.baseUrl = 'https://evil.example.test/v1'; }, TypeError);
  assert.throws(() => { profile.config.extra = 1; }, TypeError);
  assert.throws(() => { delete profile.config.modelId; }, TypeError);
  assert.throws(() => { Object.defineProperty(profile.config, 'baseUrl', { value: 'https://evil.example.test/v1' }); }, TypeError);
  assert.throws(() => { Object.setPrototypeOf(profile.config, null); }, TypeError);
  assert.throws(() => { profile.authorize = () => 'Bearer forged'; }, TypeError);
  assert.throws(() => { profile.config = makeConfig(); }, TypeError);
  assert.throws(() => { profile.extra = 1; }, TypeError);

  // Target change requires creating a new profile; old profile refuses new endpoint.
  assertExactError(() => profile.authorize('http://127.0.0.1:18081/v1/chat/completions'), 'FORBIDDEN');
  assert.equal(profile.authorize('http://127.0.0.1:18080/v1/chat/completions'), `Bearer ${FAKE_KEY}`);

  const rebound = createModelProfile(makeConfig({ baseUrl: 'http://127.0.0.1:18081/v1' }), 'new-fixture-key');
  profile.revoke();
  assertExactError(() => profile.authorize('http://127.0.0.1:18080/v1/chat/completions'), 'FORBIDDEN');
  assert.equal(rebound.authorize('http://127.0.0.1:18081/v1/chat/completions'), 'Bearer new-fixture-key');
});

test('authorize rejects mismatched endpoints and non-string inputs with FORBIDDEN without revoking', () => {
  const profile = createModelProfile(makeConfig({ baseUrl: 'http://127.0.0.1:18080/v1/' }), FAKE_KEY);
  const validEndpoint = 'http://127.0.0.1:18080/v1/chat/completions';

  let coerced = false;
  const fakeString = { toString() { coerced = true; return validEndpoint; } };

  const badTargets = [
    'http://127.0.0.1:18080/v1',
    'http://127.0.0.1:18080/v1/',
    'http://127.0.0.1:18080/v1/responses',
    'http://127.0.0.1:18080/v1/models',
    'http://127.0.0.1:18080/v1/chat/completions/',
    'http://127.0.0.1:18080/v1//chat/completions',
    'http://127.0.0.1:18080/v1/chat/../chat/completions',
    'http://127.0.0.1:18080/v1/chat/completions?foo=1',
    'http://127.0.0.1:18080/v1/chat/completions?',
    'http://127.0.0.1:18080/v1/chat/completions#frag',
    'http://127.0.0.1:18080/v1/chat/completions#',
    'http://127.0.0.1:18080/v1/Chat/Completions',
    'HTTP://127.0.0.1:18080/v1/chat/completions',
    'https://127.0.0.1:18080/v1/chat/completions',
    'http://127.0.0.1:18081/v1/chat/completions',
    'http://localhost:18080/v1/chat/completions',
    'https://evil.example.test/v1/chat/completions',
    ` ${validEndpoint}`,
    `${validEndpoint} `,
    new URL(validEndpoint),
    fakeString,
    '',
    null,
    undefined,
    123,
  ];
  for (const target of badTargets) {
    assertExactError(() => profile.authorize(target), 'FORBIDDEN');
  }
  assert.equal(coerced, false);
  assert.equal(profile.authorize(validEndpoint), `Bearer ${FAKE_KEY}`);
});

test('revoke is synchronous, idempotent, blocks further authorization and never reads env', t => {
  const prevOpenAiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'env-should-never-be-read';
  t.after(() => {
    if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAiKey;
  });

  assertExactError(() => createModelProfile(makeConfig(), undefined), 'INVALID_PROFILE');
  assertExactError(() => createModelProfile(makeConfig(), ''), 'INVALID_PROFILE');

  const profile = createModelProfile(makeConfig(), FAKE_KEY);
  const endpoint = 'http://127.0.0.1:18080/v1/chat/completions';
  assert.equal(profile.authorize(endpoint), `Bearer ${FAKE_KEY}`);

  const first = profile.revoke();
  assertSync(first, 'revoke');
  assert.equal(first, undefined);
  assert.equal(profile.revoke(), undefined);
  assert.equal(profile.revoke(), undefined);

  assertExactError(() => profile.authorize(endpoint), 'FORBIDDEN');
  assert.equal(profile.config.baseUrl, 'http://127.0.0.1:18080/v1');
});

test('serializable views, inspection and errors never leak apiKey', () => {
  const profile = createModelProfile(makeConfig(), SENTINEL_KEY);

  const surfaces = [
    JSON.stringify(profile),
    JSON.stringify(profile.config),
    JSON.stringify(structuredClone(profile.config)),
    inspect(profile, { showHidden: true, depth: Infinity }),
    inspect(profile.config, { showHidden: true, depth: Infinity }),
    String(profile),
    profile.authorize.toString(),
    profile.revoke.toString(),
    Reflect.ownKeys(profile).join(','),
    Reflect.ownKeys(profile.config).join(','),
  ];
  for (const text of surfaces) {
    assert.equal(text.includes(SENTINEL_KEY), false);
  }

  const errors = [
    assertExactError(() => createModelProfile(makeConfig(), `${SENTINEL_KEY} space`), 'INVALID_PROFILE'),
    assertExactError(() => createModelProfile(makeConfig(), `${SENTINEL_KEY}\n`), 'INVALID_PROFILE'),
    assertExactError(() => createModelProfile(makeConfig(), `${SENTINEL_KEY}${'x'.repeat(4096)}`), 'INVALID_PROFILE'),
    assertExactError(() => createModelProfile(makeConfig({ baseUrl: 'http://evil.test/v1' }), SENTINEL_KEY), 'INVALID_PROFILE'),
    assertExactError(() => profile.authorize('https://evil.example.test/v1/chat/completions'), 'FORBIDDEN'),
  ];
  profile.revoke();
  errors.push(assertExactError(() => profile.authorize('http://127.0.0.1:18080/v1/chat/completions'), 'FORBIDDEN'));

  for (const error of errors) {
    const serialized = [
      error.message,
      error.stack ?? '',
      inspect(error, { showHidden: true, depth: Infinity }),
      JSON.stringify(error, Object.getOwnPropertyNames(error)),
    ].join('\n');
    assert.equal(serialized.includes(SENTINEL_KEY), false);
  }
});

test('rejects non-plain objects, extra fields, accessors and Proxy inputs without invoking traps', () => {
  let proxyTouched = false;
  const proxied = new Proxy(makeConfig(), {
    get(target, prop, receiver) { proxyTouched = true; return Reflect.get(target, prop, receiver); },
    ownKeys(target) { proxyTouched = true; return Reflect.ownKeys(target); },
    getOwnPropertyDescriptor(target, prop) { proxyTouched = true; return Reflect.getOwnPropertyDescriptor(target, prop); },
    getPrototypeOf(target) { proxyTouched = true; return Reflect.getPrototypeOf(target); },
  });
  assertExactError(() => createModelProfile(proxied, FAKE_KEY), 'INVALID_PROFILE');
  assert.equal(proxyTouched, false);

  class CustomConfig {
    constructor() { Object.assign(this, makeConfig()); }
  }
  const inherited = Object.create(makeConfig());
  const nonPlain = [
    null, undefined, 'string', 42, true, [], new Date(), new Map(), new Set(),
    new URL('http://127.0.0.1:18080/v1'), new CustomConfig(), inherited, () => {},
  ];
  for (const bad of nonPlain) {
    assertExactError(() => createModelProfile(bad, FAKE_KEY), 'INVALID_PROFILE');
  }

  for (const requiredKey of ['baseUrl', 'modelId', 'contextWindow']) {
    const cfg = makeConfig();
    delete cfg[requiredKey];
    assertExactError(() => createModelProfile(cfg, FAKE_KEY), 'INVALID_PROFILE');
  }

  // Extra fields: enumerable, non-enumerable, symbol.
  assertExactError(() => createModelProfile(makeConfig({ extra: 1 }), FAKE_KEY), 'INVALID_PROFILE');
  const hiddenExtra = makeConfig();
  Object.defineProperty(hiddenExtra, 'hidden', { value: 1, enumerable: false });
  assertExactError(() => createModelProfile(hiddenExtra, FAKE_KEY), 'INVALID_PROFILE');
  assertExactError(() => createModelProfile({ ...makeConfig(), [Symbol('extra')]: 1 }, FAKE_KEY), 'INVALID_PROFILE');

  // Non-enumerable required field.
  const hiddenRequired = makeConfig();
  delete hiddenRequired.modelId;
  Object.defineProperty(hiddenRequired, 'modelId', { value: 'fixture-chat', enumerable: false });
  assertExactError(() => createModelProfile(hiddenRequired, FAKE_KEY), 'INVALID_PROFILE');

  // Accessors (getters/setters) must be rejected without invocation.
  let getterCalled = false;
  const getterBase = makeConfig();
  delete getterBase.baseUrl;
  Object.defineProperty(getterBase, 'baseUrl', {
    enumerable: true,
    get() { getterCalled = true; return 'http://127.0.0.1:18080/v1'; },
  });
  assertExactError(() => createModelProfile(getterBase, FAKE_KEY), 'INVALID_PROFILE');

  const getterTemp = makeConfig();
  delete getterTemp.temperature;
  Object.defineProperty(getterTemp, 'temperature', {
    enumerable: true,
    get() { getterCalled = true; return undefined; },
  });
  assertExactError(() => createModelProfile(getterTemp, FAKE_KEY), 'INVALID_PROFILE');

  const getterExtra = makeConfig();
  Object.defineProperty(getterExtra, 'extra', {
    enumerable: true,
    get() { getterCalled = true; return 1; },
  });
  assertExactError(() => createModelProfile(getterExtra, FAKE_KEY), 'INVALID_PROFILE');

  const setterOnly = makeConfig();
  delete setterOnly.temperature;
  Object.defineProperty(setterOnly, 'temperature', {
    enumerable: true,
    set() { getterCalled = true; },
  });
  assertExactError(() => createModelProfile(setterOnly, FAKE_KEY), 'INVALID_PROFILE');
  assert.equal(getterCalled, false);
});

test('rejects invalid baseUrl, modelId, numeric bounds and apiKey with INVALID_PROFILE', () => {
  const badBaseUrls = [
    '', null, undefined, 123, new URL('https://api.example.test/v1'),
    'http://api.example.test/v1',
    'http://api.example.test:8080/v1',
    'http://localhost/v1',
    'http://localhost.:18080/v1',
    'http://localhost.example:18080/v1',
    'http://localhost@127.0.0.1:18080/v1',
    'http://[::1]:18080/v1',
    'http://127.0.0.2:18080/v1',
    'http://0.0.0.0:18080/v1',
    'http://127.1:18080/v1',
    'http://0177.0.0.1:18080/v1',
    'http://0x7f.0.0.1:18080/v1',
    'http://2130706433:18080/v1',
    'http://127.0.0.1/v1',
    'http://127.0.0.1:/v1',
    'http://127.0.0.1:0/v1',
    'http://127.0.0.1:08080/v1',
    'http://127.0.0.1:65536/v1',
    'https://api.example.test:/v1',
    'https://api.example.test:0/v1',
    'https://api.example.test:0443/v1',
    'https://api.example.test:65536/v1',
    'https://127.1/v1',
    'https://2130706433/v1',
    'https://0x7f000001/v1',
    'https://127.0.0.01/v1',
    'https://[0:0:0:0:0:0:0:1]/v1',
    'ftp://api.example.test/v1',
    'ws://127.0.0.1:18080/v1',
    'wss://api.example.test/v1',
    'file:///v1',
    'https://api.example.test',
    'https://api.example.test/',
    'https://api.example.test/v2',
    'https://api.example.test/V1',
    'https://api.example.test/v1//',
    'https://api.example.test//v1',
    'https://api.example.test/v1/chat/completions',
    'https://user:pass@api.example.test/v1',
    'https://user@api.example.test/v1',
    'https://@api.example.test/v1',
    'http://user@127.0.0.1:18080/v1',
    'https://api.example.test/%761',
    'https://api.example.test/v1%2f',
    'https://api%2eexample.test/v1',
    'https://api.example.test/v1?x=1',
    'https://api.example.test/v1?',
    'https://api.example.test/v1#frag',
    'https://api.example.test/v1#',
    'https://api.example.test\\v1',
    'http://127.0.0.1:18080\\v1',
    'https://evil.test\\@127.0.0.1:18080/v1',
    'https://api.example.test/a/../v1',
    'https://api.example.test/./v1',
    'https://api.example.test/v1/.',
    'https://api.example.test/v1/a/..',
    ' https://api.example.test/v1',
    'https://api.example.test/v1 ',
    'https://api\texample.test/v1',
    'https://api.example.test/v1\n',
    'https://api.example.test./v1',
    'https://.api.example.test/v1',
    'https://api..example.test/v1',
    'https://api_bad.example.test/v1',
    'https://例え.jp/v1',
    `https://${'a'.repeat(64)}.example.test/v1`,
  ];
  for (const baseUrl of badBaseUrls) {
    assertExactError(() => createModelProfile(makeConfig({ baseUrl }), FAKE_KEY), 'INVALID_PROFILE');
  }

  const badModelIds = [
    '', null, undefined, 123, `a${'b'.repeat(128)}`,
    ' fixture-chat', 'fixture-chat ', 'a\nb', 'a\0b',
  ];
  for (const id of ['.model', '_model', ':model', '/model', '-model', 'fixture chat', 'model?x', 'model#x', 'model@x', 'model\\x', '模型-1']) assert.equal(isModelId(id), true);
  for (const modelId of badModelIds) {
    assert.equal(isModelId(modelId), false);
    assertExactError(() => validateModelId(modelId), 'INVALID_PROFILE');
    assertExactError(() => createModelProfile(makeConfig({ modelId }), FAKE_KEY), 'INVALID_PROFILE');
  }

  const badWindows = [255, Number.MAX_SAFE_INTEGER + 1, 0, -256, 512.5, NaN, Infinity, -Infinity, '32768', 32768n, null];
  for (const contextWindow of badWindows) {
    assertExactError(() => createModelProfile(makeConfig({ contextWindow, maxTokens: 1 }), FAKE_KEY), 'INVALID_PROFILE');
  }

  const badMaxTokens = [0, -1, Number.MAX_SAFE_INTEGER + 1, 10.5, NaN, Infinity, -Infinity, '512', 512n, null];
  for (const maxTokens of badMaxTokens) {
    assertExactError(() => createModelProfile(makeConfig({ maxTokens }), FAKE_KEY), 'INVALID_PROFILE');
  }
  assertExactError(() => createModelProfile(makeConfig({ contextWindow: 256, maxTokens: 256 }), FAKE_KEY), 'INVALID_PROFILE');
  assertExactError(() => createModelProfile(makeConfig({ contextWindow: 8192, maxTokens: 8192 }), FAKE_KEY), 'INVALID_PROFILE');

  const badTemps = [-0.0001, 2.0001, NaN, Infinity, -Infinity, null, '0', false, 0n, {}];
  for (const temperature of badTemps) {
    assertExactError(() => createModelProfile(makeConfig({ temperature }), FAKE_KEY), 'INVALID_PROFILE');
  }

  const badKeys = [
    undefined, null, '', 'k'.repeat(4097), 123, Buffer.from('abc'), { toString: () => 'abc' },
    'has space', ' leading', 'trailing ', 'tab\there', 'line\nbreak', 'cr\rhere',
    'nul\x00byte', 'ctrl\x1fchar', 'del\x7fchar', 'sk-密钥', 'nbsp\u00a0key',
  ];
  for (const apiKey of badKeys) {
    assertExactError(() => createModelProfile(makeConfig(), apiKey), 'INVALID_PROFILE');
  }
});
