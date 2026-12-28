// Adapted from VCPChat side-pane-state.js (CC BY-NC-SA 4.0), see SOURCES.md.
import { images } from '../attachments/images.mjs';
const get = id => document.getElementById(id);

export function mountPreview(api, signal, sharedTray) {
  const pane = get('vcpSidePane');
  const list = get('workspaceFiles');
  const strip = pane.querySelector('.side-pane-tabs');
  const body = get('workspaceText');
  const note = get('previewStatus');
  const picker = get('workspacePickerBtn');
  const image = get('pickImage');
  const tray = sharedTray ?? images(get('attachmentPreviewArea'));
  let scope, canAttach = false, epoch = 0, busy = false, tabs = [], active;
  const toggle = get('toggleInspector');
  const compact = matchMedia('(max-width:768px)');
  const home = get('inspectorHome');
  const filesView = get('inspectorFiles');
  const hide = get('hideInspector');
  function show(open) {
    if (!open && pane.contains(document.activeElement)) toggle.focus();
    pane.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      if (compact.matches && !get('sidebar').hidden) get('toggleSidebarModeBtn').click();
      hide.focus({ preventScroll: true });
    }
  }
  function updateDetails() {
    get('detailAgent').textContent = get('currentChatAgentName').textContent;
    get('detailTopic').textContent = get('topicName').textContent || '尚无话题';
  }
  // Watch only the two display names; never observe the streaming transcript.
  const names = new MutationObserver(updateDetails);
  for (const id of ['currentChatAgentName', 'topicName']) names.observe(get(id), { childList: true });
  signal.addEventListener('abort', () => names.disconnect(), { once: true });
  updateDetails();
  toggle.addEventListener('click', () => show(pane.hidden), { signal });
  hide.addEventListener('click', () => show(false), { signal });
  get('toggleSidebarModeBtn').addEventListener('click', () => {
    if (!pane.hidden && get('sidebar').hidden && compact.matches) show(false);
  }, { signal });
  document.addEventListener('keydown', e => {
    if (!pane.hidden && e.key === 'Escape' && !e.isComposing && e.keyCode !== 229 && !e.defaultPrevented && !document.querySelector('dialog:modal')) {
      e.preventDefault();
      show(false);
    }
  }, { signal });
  get('inspectFolder').addEventListener('click', () => picker.click(), { signal });
  get('inspectImage').addEventListener('click', () => image.click(), { signal });
  function buttons() {
    picker.disabled = busy || !scope;
    image.disabled = busy || (!scope && !canAttach) || tray.full();
    get('inspectFolder').disabled = picker.disabled;
    get('inspectImage').disabled = image.disabled;
    get('clearPreview').disabled = !scope && !tray.count();
  }
  function reset(clearImages = false) {
    epoch++;
    tabs = [];
    active = undefined;
    strip.replaceChildren();
    body.textContent = '';
    list.replaceChildren();
    get('workspaceName').textContent = '';
    home.hidden = false;
    filesView.hidden = true;
    get('closeFile').disabled = true;
    if (clearImages) tray.clear();
    note.textContent = '';
    buttons();
    const at = epoch;
    api.clear().then(ok => { if (ok !== true) throw Error(); }).catch(() => { if (!signal.aborted && at === epoch) note.textContent = '未能清除预览，请关闭窗口。'; });
  }
  async function run(task, allowDraft = false) {
    if (busy || (!scope && !(allowDraft && canAttach)) || signal.aborted) return;
    busy = true;
    buttons();
    const at = epoch;
    const valid = () => !signal.aborted && at === epoch;
    note.textContent = '';
    try { await task(valid); }
    catch { if (valid()) note.textContent = '图片或工作区读取失败，请检查格式（PNG/JPEG/WebP/GIF ≤ 4 MiB）后重试。'; }
    finally { busy = false; if (!signal.aborted) buttons(); }
  }
  function activateTab(tab) {
    active = tab;
    body.textContent = tab?.text ?? '';
    get('closeFile').disabled = !tab;
    strip.replaceChildren(...tabs.map(item => {
      const button = document.createElement('button');
      button.textContent = button.title = item.name;
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', String(item === active));
      button.onclick = () => { activateTab(item); strip.querySelector('[aria-selected=true]').focus(); };
      return button;
    }));
  }
  function closeTab() {
    const i = tabs.indexOf(active);
    if (i < 0) return;
    tabs.splice(i, 1);
    activateTab(tabs[i - 1] ?? tabs[i]);
  }
  function openTab(file) {
    const existing = tabs.find(tab => tab.handle === file.handle);
    if (existing) return activateTab(existing);
    if (tabs.length >= 8) { note.textContent = '最多打开 8 个文件，请先关闭一个。'; return; }
    return run(async valid => {
      const result = await api.read(file.handle);
      if (!valid()) return;
      if (result.error) throw Error();
      const tab = { ...file, text: result.text };
      tabs.push(tab);
      activateTab(tab);
    });
  }
  picker.addEventListener('click', () => run(async valid => {
    const data = await api.pickWorkspace();
    if (!valid() || !data) return;
    if (data.error) throw Error();
    tabs = [];
    activateTab();
    list.replaceChildren();
    get('workspaceName').textContent = data.name;
    home.hidden = true;
    filesView.hidden = false;
    show(true);
    const files = await api.list(data.handle);
    if (!valid()) return;
    if (!Array.isArray(files)) throw Error();
    list.replaceChildren(...files.map(file => {
      const button = document.createElement('button');
      button.textContent = button.title = file.name;
      button.onclick = () => openTab(file);
      return button;
    }));
    if (!files.length) list.textContent = '此目录顶层没有可预览的文本文件。';
  }), { signal });
  image.addEventListener('click', () => run(async valid => {
    const picked = await api.pickImage();
    if (!valid() || !picked) return;
    if (picked.error) throw Error();
    const grants = picked.items ?? [picked];
    for (const grant of grants) {
      if (tray.full()) break;
      let result;
      try { result = await api.read(grant.handle); }
      finally { if (valid()) await api.revoke(grant.handle); }
      if (!valid()) return;
      if (!result?.dataUrl) throw Error();
      await tray.add({ name: grant.name, dataUrl: result.dataUrl }, valid);
    }
  }, true), { signal });
  get('attachmentPreviewArea').addEventListener('click', buttons, { signal });
  get('closeFile').addEventListener('click', closeTab, { signal });
  function clearAndClose() {
    show(false);
    reset(true);
  }
  for (const id of ['clearPreview', 'closeSidePaneBtn']) get(id).addEventListener('click', clearAndClose, { signal });
  signal.addEventListener('abort', () => reset(true), { once: true });
  buttons();
  let draftOwner;
  const updateScope = (next, hasActiveAgent = Boolean(next), owner) => {
    canAttach = hasActiveAgent;
    if (scope === next && (next || draftOwner === owner)) {
      buttons();
      return;
    }
    scope = next;
    draftOwner = owner;
    reset(false);
  };
  updateScope.syncButtons = buttons;
  return updateScope;
}
