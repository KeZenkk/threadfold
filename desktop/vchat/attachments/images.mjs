// VCPChat attachmentSortable.js (CC BY-NC-SA 4.0), see ../workspace/SOURCES.md.
export function reorderArrayByMove(list, fromIndex, toIndex) {
  if (!Array.isArray(list)) return [];
  const len = list.length;
  if (len < 2) return [...list];
  if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) return [...list];
  if (fromIndex < 0 || fromIndex >= len || toIndex < 0 || toIndex >= len || fromIndex === toIndex) return [...list];
  const next = [...list];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES = 8;
const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function normalizeMime(type, name = '') {
  const lower = (type || '').toLowerCase();
  if (lower === 'image/jpg') return 'image/jpeg';
  if (ALLOWED_MIMES.has(lower)) return lower;
  const ext = name.toLowerCase();
  if (ext.endsWith('.png')) return 'image/png';
  if (ext.endsWith('.jpg') || ext.endsWith('.jpeg')) return 'image/jpeg';
  if (ext.endsWith('.webp')) return 'image/webp';
  if (ext.endsWith('.gif')) return 'image/gif';
  return '';
}

function samePayloads(left, right) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i].name !== right[i].name || left[i].mimeType !== right[i].mimeType || left[i].data !== right[i].data) {
      return false;
    }
  }
  return true;
}

export function images(root, onChange) {
  let cards = [];
  let syncEpoch = 0, restoring;
  function list() {
    return cards.map(entry => entry.payload);
  }
  function sync(notify = true) {
    root.replaceChildren(...cards.map(entry => entry.card));
    cards.forEach(({ card }, i) => {
      const [left, right] = card.querySelectorAll('button');
      left.disabled = i === 0;
      right.disabled = i === cards.length - 1;
    });
    if (notify) onChange?.(list());
  }
  async function buildEntry(payload, bytes) {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: payload.mimeType }));
    try {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 160 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const card = document.createElement('figure');
      const label = document.createElement('figcaption');
      label.textContent = label.title = payload.name;
      card.append(canvas, label);
      const entry = { card, canvas, payload };
      for (const [step, title, glyph] of [[-1, '前移', '←'], [1, '后移', '→'], [0, '移除', '×']]) {
        const action = document.createElement('button');
        action.type = 'button';
        action.textContent = glyph;
        action.ariaLabel = action.title = title + ' ' + payload.name;
        action.onclick = () => {
          const i = cards.indexOf(entry);
          if (i < 0) return;
          if (step) cards = reorderArrayByMove(cards, i, i + step);
          else { cards.splice(i, 1); canvas.width = 0; }
          sync(true);
          if (step) card.querySelector('button:not(:disabled)')?.focus();
        };
        card.append(action);
      }
      return entry;
    } finally {
      bitmap.close();
    }
  }
  async function add({ name, dataUrl }, valid = () => true) {
    if (restoring) await restoring.promise;
    if (!valid()) return;
    if (cards.length >= MAX_IMAGES) throw new Error('LIMIT');
    const comma = dataUrl.indexOf(',');
    const header = comma > 0 ? dataUrl.slice(0, comma) : '';
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64$/i.exec(header);
    const mimeType = match ? match[1].toLowerCase() : normalizeMime('', name);
    if (!mimeType) throw new Error('FORMAT');
    const data = dataUrl.slice(comma + 1);
    const bytes = Uint8Array.fromBase64(data);
    if (!bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) throw new Error('SIZE');
    const entry = await buildEntry(Object.freeze({ name: name || 'image.png', mimeType, data }), bytes);
    if (!valid() || cards.length >= MAX_IMAGES) {
      entry.canvas.width = 0;
      return;
    }
    cards.push(entry);
    sync(true);
  }
  async function addFile(file, valid = () => true) {
    if (restoring) await restoring.promise;
    if (!valid()) return;
    if (cards.length >= MAX_IMAGES) throw new Error('LIMIT');
    if (!file || file.size === 0 || file.size > MAX_IMAGE_BYTES) throw new Error('SIZE');
    const name = (file.name && file.name.trim()) || `粘贴图片-${cards.length + 1}.png`;
    const mimeType = normalizeMime(file.type, name);
    if (!mimeType) throw new Error('FORMAT');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) throw new Error('SIZE');
    const data = bytes.toBase64();
    const entry = await buildEntry(Object.freeze({ name, mimeType, data }), bytes);
    if (!valid() || cards.length >= MAX_IMAGES) {
      entry.canvas.width = 0;
      return;
    }
    cards.push(entry);
    sync(true);
  }
  function disposeCards() {
    for (const { canvas } of cards) canvas.width = 0;
    cards = [];
  }
  async function set(items = []) {
    if (restoring && samePayloads(restoring.items, items)) return restoring.promise;
    if (!restoring && samePayloads(list(), items)) return;
    // A switch to an empty draft must also cancel the previous decode.
    const token = ++syncEpoch;
    restoring = undefined;
    disposeCards();
    sync(false);
    if (!items.length) return;
    const promise = restore(items, token);
    restoring = { items, promise };
    try { await promise; }
    finally { if (token === syncEpoch) restoring = undefined; }
  }
  async function restore(items, token) {
    const built = [];
    for (const item of items.slice(0, MAX_IMAGES)) {
      try {
        const bytes = Uint8Array.fromBase64(item.data);
        built.push(await buildEntry(Object.freeze({ name: item.name, mimeType: item.mimeType, data: item.data }), bytes));
      } catch { /* Skip invalid item. */ }
      if (token !== syncEpoch) {
        for (const b of built) b.canvas.width = 0;
        return;
      }
    }
    cards = built;
    sync(false);
  }
  return {
    add,
    addFile,
    set,
    list,
    count: () => cards.length,
    full: () => cards.length >= MAX_IMAGES,
    clear(silent = false) {
      syncEpoch++;
      restoring = undefined;
      disposeCards();
      sync(!silent);
    },
  };
}
