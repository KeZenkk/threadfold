// First choice is the default. Values use the same strings as the preference bridge.
export const harnessChoices = {
  executionMode: [['chat', '单轮对话'], ['guided', '受控多跳续跑'], ['autonomous', '目标闭环自驱']],
  maxContinuations: ['3', '1', '6', '12'].map(n => [n, `${n} 跳`]),
  steerMode: [['coalesce', '工具间隙合流'], ['queue', '轮末排队']],
  evidenceGate: [['strict', '强制验证'], ['advisory', '仅提示']],
  safeFold: [['off', '关闭'], ['auto', '安全点自动折叠']],
  foldThreshold: ['70', '50', '85'].map(n => [n, `${n}%`]),
  inkHandoff: [['off', '关闭'], ['session', '会话内交接']],
  inkBudgetKb: ['16', '8', '32'].map(n => [n, `${n} KiB`]),
  abilityLoading: [['on-demand', '按需动态装载'], ['eager', '启动时预载']],
  urlFetch: [['off', '关闭（默认离线）'], ['ask', '开启（逐网址确认）']],
  writeBoundary: [['confirm', '逐笔审批'], ['readonly', '纯只读探针'], ['scoped', '授权工作区写锁']],
  sandboxCache: [['instant', '即时恢复'], ['cold', '冷启动']],
  topology: [['solo', '单主控'], ['crew', '常驻专员编队'], ['swarm', '并行扇出工作池']],
  lockGranularity: [['symbol', 'AST 符号级'], ['file', '文件级']],
  blackboard: [['on', '开启'], ['off', '关闭']],
};
export const transports = { 'mcp-sse': 'MCP SSE', 'mcp-stdio': '本地命令 Stdio', 'http-tool': 'HTTP 工具' };
export const permissions = { readonly: '只读', ask: '每次询问' };

const prefix = 'threadfold.harness.';
const host = globalThis.window?.foldPrefs;
const listeners = new Set();
function load(key) {
  try { return host?.get(prefix + key) ?? window.localStorage.getItem(prefix + key); }
  catch { return null; }
}
function save(key, value) {
  const name = prefix + key;
  try {
    if (value === null) window.localStorage.removeItem(name);
    else window.localStorage.setItem(name, value);
  } catch (error) {
    if (!host) throw error;
  }
  if (host) Promise.resolve(host.set(name, value)).then(ok => {
    if (ok === false) throw new Error('无法保存内核偏好。');
  }).catch(console.error);
}

function cleanEndpoint({ id, name, transport, target, permission = 'readonly', enabled = true }) {
  if (typeof id !== 'string' || !/^[a-z0-9_.-]+$/i.test(id) ||
      typeof name !== 'string' || !name.trim() || typeof target !== 'string' || !target.trim() ||
      /[\p{Cc}\u2028\u2029]/u.test(name + target) || typeof enabled !== 'boolean' ||
      typeof transport !== 'string' || !Object.hasOwn(transports, transport) ||
      typeof permission !== 'string' || !Object.hasOwn(permissions, permission)) {
    throw new TypeError('请填写有效的接口名称、协议、地址或命令。');
  }
  if (transport !== 'mcp-stdio') {
    const url = URL.parse(target);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new TypeError('请使用不含账号密码的 HTTP 或 HTTPS 地址。');
    }
  }
  return Object.freeze({ id, name: name.trim(), transport, target: target.trim(), permission, enabled });
}

// One key per slot: a toggle never rewrites the other services or splits a record.
const slots = Array(16).fill(null);
for (let i = 0; i < slots.length; i++) {
  const raw = load(`endpoints.${i}`);
  if (!raw) continue;
  try {
    const entry = cleanEndpoint(JSON.parse(raw));
    if (!slots.some(item => item?.id === entry.id)) slots[i] = entry;
  } catch { /* Ignore only the damaged slot. */ }
}
const endpointList = () => Object.freeze(slots.filter(Boolean));
let state = Object.freeze({
  ...Object.fromEntries(Object.entries(harnessChoices).map(([key, choices]) => {
    const saved = load(key);
    return [key, choices.some(([value]) => value === saved) ? saved : choices[0][0]];
  })),
  endpoints: endpointList(),
});
function publish(key, value) {
  state = Object.freeze({ ...state, [key]: value });
  for (const listener of listeners) listener(state);
}
export function readHarness() { return state; }
export function listEndpoints() { return state.endpoints; }
export function subscribeHarness(fn) {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}
export function setHarnessField(key, value) {
  if (!Object.hasOwn(harnessChoices, key) || !harnessChoices[key].some(([v]) => v === value)) {
    throw new TypeError('无效的内核选项。');
  }
  if (state[key] === value) return;
  save(key, value);
  publish(key, value);
}
function writeSlot(index, entry) {
  if (index < 0) throw new Error('接口不存在。');
  const raw = entry && JSON.stringify(entry);
  if (raw && raw.length > 2048) throw new RangeError('接口配置超过单项存储上限（2048 字符）。');
  save(`endpoints.${index}`, raw);
  slots[index] = entry;
  publish('endpoints', endpointList());
  return entry;
}
export function addEndpoint(entry) {
  const index = slots.indexOf(null);
  if (index < 0) throw new RangeError('最多可注册 16 个接口。');
  const item = cleanEndpoint({ ...entry, id: entry.id ?? crypto.randomUUID() });
  if (slots.some(slot => slot?.id === item.id)) throw new Error('接口标识重复。');
  return writeSlot(index, item);
}
export function toggleEndpoint(id) {
  const index = slots.findIndex(slot => slot && slot.id === id);
  const item = slots[index];
  return writeSlot(index, item && Object.freeze({ ...item, enabled: !item.enabled }));
}
export function removeEndpoint(id) {
  writeSlot(slots.findIndex(slot => slot && slot.id === id), null);
}

if (typeof window !== 'undefined') window.foldHarness = Object.freeze({
  readHarness, setHarnessField, listEndpoints, addEndpoint, toggleEndpoint, removeEndpoint, subscribeHarness,
});
