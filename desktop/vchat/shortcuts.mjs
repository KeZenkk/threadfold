export const SHORTCUT_ACTIONS = Object.freeze([
  { id: 'openSettings', label: '打开 / 关闭设置', description: '随时呼出或收起设置面板。', defaultCombo: 'Ctrl+,' },
  { id: 'newTopic', label: '新建话题', description: '在当前助手下立即开启新对话。', defaultCombo: 'Ctrl+N' },
  { id: 'toggleSidebar', label: '切换左侧栏', description: '展开或收起助手与话题导航栏。', defaultCombo: 'Ctrl+B' },
  { id: 'toggleInspector', label: '切换右侧详情栏', description: '展开或收起会话详情与工作区。', defaultCombo: 'Ctrl+I' },
  { id: 'openModelPicker', label: '切换模型选择器', description: '快速呼出右下角模型与推理面板。', defaultCombo: 'Ctrl+M' },
  { id: 'focusInput', label: '聚焦消息输入框', description: '将光标直接移入底部输入框。', defaultCombo: 'Ctrl+/' },
  { id: 'zoomIn', label: '放大界面', description: '增大界面整体显示比例。', defaultCombo: 'Ctrl+=' },
  { id: 'zoomOut', label: '缩小界面', description: '减小界面整体显示比例。', defaultCombo: 'Ctrl+-' },
  { id: 'zoomReset', label: '重置界面缩放', description: '恢复 100% 默认显示比例。', defaultCombo: 'Ctrl+0' },
].map(Object.freeze));

const prefix = 'threadfold.shortcuts.';
const host = globalThis.window?.foldPrefs;
const listeners = new Set();
const defaults = Object.freeze(Object.fromEntries(SHORTCUT_ACTIONS.map(({ id, defaultCombo }) => [id, defaultCombo])));
let recording = false;

export function setRecordingShortcut(active) {
  recording = Boolean(active);
  if (globalThis.document) document.documentElement.dataset.recordingShortcut = recording ? 'true' : '';
  globalThis.window?.windowControls?.setRecordingKeys?.(recording);
}

export function isRecordingShortcut() { return recording; }

export function formatShortcutParts(combo) { return combo.split('+'); }

export function eventToShortcut(event) {
  const { key, altKey, shiftKey } = event;
  if (!key || event.isComposing || event.keyCode === 229 ||
      /^(Control|Shift|Alt|AltGraph|Meta|Dead|Process|Unidentified)$/.test(key)) return '';
  const ctrl = event.ctrlKey || event.metaKey;
  if (!ctrl && !altKey && !/^F([1-9]|1[0-2])$/.test(key)) return '';
  // The plus key may be Shift+= or a separate key on the numeric keypad.
  const plus = key === '+' || key === '=';
  const parts = [];
  if (ctrl) parts.push('Ctrl');
  if (altKey) parts.push('Alt');
  if (shiftKey && !plus) parts.push('Shift');
  parts.push(plus ? '=' : key === ' ' ? 'Space' : key.length === 1 ? key.toUpperCase() : key);
  return parts.join('+');
}

function normalize(combo) {
  if (typeof combo !== 'string') return '';
  const parts = formatShortcutParts(combo.replace(/\+\+$/, '+='));
  const key = parts.pop();
  if (!parts.every(part => ['Ctrl', 'Meta', 'Alt', 'Shift'].includes(part))) return '';
  return eventToShortcut({ key, ctrlKey: parts.includes('Ctrl'), metaKey: parts.includes('Meta'),
    altKey: parts.includes('Alt'), shiftKey: parts.includes('Shift') });
}

function load({ id, defaultCombo }) {
  const key = prefix + id;
  let saved;
  try { saved = host?.get(key) ?? globalThis.localStorage?.getItem(key); }
  catch { /* Storage unavailable: use the default for this action. */ }
  return [id, normalize(saved) || defaultCombo];
}
let bindings = Object.freeze(Object.fromEntries(SHORTCUT_ACTIONS.map(load)));

export function readShortcuts() { return bindings; }

export function matchShortcut(event, actionId) {
  return !isRecordingShortcut() && eventToShortcut(event) === bindings[actionId];
}

function publish(next) {
  for (const [id, combo] of Object.entries(next)) {
    if (bindings[id] === combo) continue;
    const key = prefix + id;
    try { globalThis.localStorage?.setItem(key, combo); }
    catch (error) { if (!host) throw error; }
    if (host) Promise.resolve(host.set(key, combo)).then(ok => {
      if (ok === false) throw new Error('无法保存快捷键。');
    }).catch(console.error);
  }
  bindings = next;
  for (const fn of listeners) fn(bindings);
}

export function setShortcut(actionId, combo) {
  combo = normalize(combo);
  if (!combo || !Object.hasOwn(defaults, actionId)) return { ok: false };
  const conflict = SHORTCUT_ACTIONS.find(({ id }) => id !== actionId && bindings[id] === combo);
  if (conflict) return { ok: false, conflictId: conflict.id, conflictLabel: conflict.label };
  publish(Object.freeze({ ...bindings, [actionId]: combo }));
  return { ok: true, combo };
}

export function resetShortcut(actionId) { return setShortcut(actionId, defaults[actionId]); }

export function resetAllShortcuts() { publish(defaults); }

export function subscribeShortcuts(fn) {
  listeners.add(fn);
  fn(bindings);
  return () => listeners.delete(fn);
}
