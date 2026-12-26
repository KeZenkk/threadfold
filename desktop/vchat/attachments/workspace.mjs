const api = window.foldPreview;
const picker = document.querySelector('#workspacePickerBtn');
const panel = document.querySelector('#workspacePanel');
const revoke = panel.querySelector('#workspaceRevoke');
const files = panel.querySelector('#workspaceFiles');
const tabs = panel.querySelector('#workspaceTabs');
const notice = panel.querySelector('output');
const body = panel.querySelector('pre');
let root, revision = 0;
function reset() {
  revision++;
  files.replaceChildren();
  tabs.replaceChildren();
  body.textContent = notice.textContent = panel.querySelector('strong').textContent = '';
}
function button(parent, label, click) {
  const item = document.createElement('button');
  item.textContent = label;
  item.onclick = click;
  parent.append(item);
  return item;
}
function add(entry) {
  let tab;
  async function show() {
    if (picker.disabled) return;
    const token = ++revision;
    if (!tab) {
      tab = button(tabs, entry.name, show);
      const close = button(tabs, '×', () => {
        if (tab.getAttribute('aria-pressed') === 'true') {
          revision++;
          body.textContent = '';
        }
        tab.remove(); close.remove(); tab = null;
      });
      close.setAttribute('aria-label', `关闭 ${entry.name}`);
    }
    for (const other of tabs.querySelectorAll('[aria-pressed]')) other.setAttribute('aria-pressed','false');
    tab.setAttribute('aria-pressed','true');
    body.textContent = '读取中…';
    try {
      const {text} = await api.read(entry.handle);
      if (typeof text !== 'string') throw Error();
      if (token === revision) body.textContent = text;
    } catch {
      if (token === revision) body.textContent = '文件不可用或超过 256 KiB';
    }
  }
  button(files, entry.name, show);
}
async function change(remove) {
  picker.disabled = revoke.disabled = true;
  try {
    if (remove) {
      reset();
      if (root && (await api.revoke(root.handle))?.error) throw Error();
      root = null;
      panel.hidden = true;
      return;
    }
    const next = await api.pickWorkspace();
    if (!next) return;
    if (!next.handle) throw Error();
    reset();
    root = next;
    panel.hidden = false;
    panel.querySelector('strong').textContent = root.name;
    const entries = await api.list(root.handle);
    if (!Array.isArray(entries)) throw Error();
    entries.forEach(add);
    if (!entries.length) notice.textContent = '当前目录没有可预览的 TXT 或 Markdown 文件';
  } catch {
    panel.hidden = false;
    notice.textContent = remove ? '撤权失败，请重新加载窗口' : '工作区不可用，请重新选择';
  } finally {
    picker.disabled = revoke.disabled = false;
  }
}
if (api) {
  picker.hidden = false;
  picker.onclick = () => change(false);
  revoke.onclick = () => change(true);
}
