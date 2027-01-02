const SVG_NS = 'http://www.w3.org/2000/svg';
const FOLDER = 'M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2h7.4a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z';

function icon(paths, size = 16) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true'})) svg.setAttribute(k, String(v));
  for (const d of paths) { const p = document.createElementNS(SVG_NS, 'path'); p.setAttribute('d', d); svg.append(p); }
  return svg;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

export function mountForgePicker() {
  const anchor=document.getElementById('contextPressureBtn');
  const invoke=(window.chatAPI || window.electronAPI)?.foldWorkspacePicker;
  if (!anchor || !invoke || document.getElementById('forgePickerBtn')) return;
  const b=document.createElement('button'); b.id='forgePickerBtn'; b.className='chat-workspace-button'; b.type='button'; b.title='管理共享 V工程工作区';
  b.setAttribute('aria-label',b.title); b.setAttribute('aria-haspopup','dialog');
  const sourceIcon=document.querySelector('#workspacePickerBtn svg');
  if(sourceIcon) { const svg=sourceIcon.cloneNode(true); svg.setAttribute('width','16'); svg.setAttribute('height','16'); b.append(svg); } else b.append(icon([FOLDER]));
  anchor.before(b);

  const panel=el('dialog','fold-ws-dialog'); panel.setAttribute('aria-labelledby','foldWsTitle');
  const head=el('header','fold-ws-head'), titles=el('div','fold-ws-titles');
  const title=el('h2','fold-ws-title','共享工作区'); title.id='foldWsTitle';
  const count=el('span','fold-ws-count'); title.append(count);
  titles.append(title, el('p','fold-ws-sub','V工程登记的目录，对所有角色和话题开放。'));
  const close=el('button','fold-ws-close'); close.type='button'; close.setAttribute('aria-label','关闭'); close.append(icon(['M6 6l12 12','M18 6L6 18']));
  close.onclick=()=>panel.close();
  head.append(titles, close);

  const list=el('ul','fold-ws-list'); list.setAttribute('aria-label','已登记的工作区');
  const status=el('p','fold-ws-status'); status.setAttribute('role','status');

  const form=el('form','fold-ws-form');
  const label=el('label','fold-ws-label','添加工作区'); label.htmlFor='foldWsAlias';
  const row=el('div','fold-ws-row');
  const name=el('input','fold-ws-input'); name.id='foldWsAlias'; name.placeholder='别名，例如 lab'; name.required=true; name.maxLength=64; name.autocomplete='off'; name.spellcheck=false;
  const select=el('button','fold-ws-submit'); select.type='submit'; select.append(icon([FOLDER,'M12 10.5v5','M9.5 13h5']), document.createTextNode('选择目录…'));
  row.append(name, select);
  form.append(label, row, el('p','fold-ws-hint','别名只能用小写英文、数字、下划线或短横线。'));

  panel.append(head, list, status, form); document.body.append(panel);
  panel.addEventListener('click', e => { if (e.target === panel) panel.close(); });

  const setStatus=(text, state='')=>{ status.textContent=text; status.dataset.state=state; };
  function showLoading(){
    count.textContent='';
    list.replaceChildren(...[0,1].map(()=>{ const li=el('li','fold-ws-skeleton'); li.setAttribute('aria-hidden','true'); return li; }));
  }
  function render(rows){
    count.textContent=rows.length?`${rows.length} 个`:'';
    if(!rows.length){ list.replaceChildren(el('li','fold-ws-empty','还没有登记工作区。在下面起个别名，再选择目录。')); return; }
    list.replaceChildren(...rows.map(rowData=>{
      const li=el('li','fold-ws-item'); if(rowData.enabled===false) li.dataset.disabled='true';
      const body=el('div','fold-ws-body'), top=el('div','fold-ws-name');
      top.append(el('strong','',String(rowData.alias ?? '')));
      if(rowData.enabled===false) top.append(el('span','fold-ws-badge','已停用'));
      const pathText=String(rowData.path ?? ''), path=el('span','fold-ws-path',pathText); path.title=pathText;
      body.append(top, path); li.append(icon([FOLDER]), body);
      return li;
    }));
  }

  let busy=false;
  async function refresh(alias){
    if(busy) return;
    if(alias!==undefined && !/^[a-z0-9_-]{1,64}$/.test(alias)){setStatus('请用英文、数字、下划线或短横线','error');return;}
    busy=true; name.disabled=select.disabled=true;
    setStatus(alias?'等待选择和确认…':'', 'busy');
    if(!alias) showLoading();
    try {
      if(alias){if(await invoke(alias)===null){setStatus('已取消');return;} name.value='';}
      const rows=await invoke();
      if(!Array.isArray(rows)) throw Error('invalid list');
      render(rows);
      if(alias) rows.some(r=>r.alias===alias)?setStatus(`已添加 ${alias}`,'ok'):setStatus('服务未确认新增目录','error');
      else setStatus('');
    } catch {
      if(list.querySelector('.fold-ws-skeleton')) list.replaceChildren();
      setStatus(alias?'添加未确认，请重新打开核对目录、别名和服务状态。':'无法读取，请检查 Forge 服务与版本。','error');
    }
    finally {busy=false; name.disabled=select.disabled=false;}
  }
  form.onsubmit=e=>{e.preventDefault();void refresh(name.value.trim().toLowerCase());};
  b.onclick=()=>{panel.showModal();void refresh();};
}
