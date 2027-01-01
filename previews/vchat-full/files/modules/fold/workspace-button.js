export function mountForgePicker() {
  const anchor=document.getElementById('contextPressureBtn');
  const invoke=(window.chatAPI || window.electronAPI)?.foldWorkspacePicker;
  if (!anchor || !invoke || document.getElementById('forgePickerBtn')) return;
  const b=document.createElement('button'); b.id='forgePickerBtn'; b.className='chat-workspace-button'; b.type='button'; b.title='管理共享 V工程工作区';
  b.setAttribute('aria-label',b.title); b.setAttribute('aria-haspopup','dialog');
  const icon=document.querySelector('#workspacePickerBtn svg');
  if(icon) { const svg=icon.cloneNode(true); svg.setAttribute('width','16'); svg.setAttribute('height','16'); b.append(svg); } else b.textContent='📂';
  anchor.before(b);
  const panel=document.createElement('dialog'); panel.setAttribute('aria-label',b.title);
  panel.style.cssText='width:min(390px,85vw);max-height:70vh;overflow:auto;padding:18px;border:1px solid var(--border-color);border-radius:14px;background:var(--panel-bg,Canvas);color:var(--primary-text,CanvasText)';
  function add(tag,text){const el=document.createElement(tag); el.textContent=text; panel.append(el); return el;}
  const close=add('button','关闭'); close.style.float='right'; close.onclick=()=>panel.close();
  add('strong','V工程 · 共享工作区'); add('p','登记的目录对所有角色和话题开放。');
  const list=add('div',''), status=add('p',''); status.setAttribute('role','status');
  const form=add('form',''), name=document.createElement('input'), select=document.createElement('button');
  name.placeholder='工作区别名，例如 lab'; name.setAttribute('aria-label','工作区别名'); name.required=true; name.maxLength=64;
  select.textContent='选择目录并添加…'; form.append(name,select); document.body.append(panel);
  let busy=false;
  async function refresh(alias){
    if(busy) return;
    if(alias!==undefined && !/^[a-z0-9_-]{1,64}$/.test(alias)){status.textContent='请用英文、数字、下划线或短横线';return;}
    busy=true; name.disabled=select.disabled=true;
    status.textContent=alias?'等待选择和确认…':'读取中…';
    try {
      if(alias){if(await invoke(alias)===null){status.textContent='已取消';return;} name.value='';}
      const rows=await invoke();
      if(!Array.isArray(rows)) throw Error('invalid list');
      list.replaceChildren();
      for(const row of rows){
        const line=document.createElement('p'); line.style.overflowWrap='anywhere';
        line.textContent=`${row.alias}${row.enabled===false?'（停用）':''} · ${row.path}`; list.append(line);
      }
      status.textContent=alias?(rows.some(r=>r.alias===alias)?`已添加 ${alias}`:'服务未确认新增目录'):`共 ${rows.length} 个工作区`;
    } catch {status.textContent=alias?'添加未确认，请重新打开核对目录、别名和服务状态。':'无法读取，请检查 Forge 服务与版本。';}
    finally {busy=false; name.disabled=select.disabled=false;}
  }
  form.onsubmit=e=>{e.preventDefault();void refresh(name.value.trim().toLowerCase());};
  b.onclick=()=>{if(!busy) list.replaceChildren();panel.showModal();void refresh();};
}
