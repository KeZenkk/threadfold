const find=s=>document.querySelector(s);
function append(parent,tag,text){
 const el=document.createElement(tag);
 el.textContent=text;
 parent.append(el);
 return el;
}
async function update(op,id){
 const buttons=()=>document.querySelectorAll('button');
 buttons().forEach(b=>b.disabled=true);
 find('output').textContent='';
 const main=find('main');
 main.replaceChildren();
 try {
  const {agent,root,plugins,community}=await window.manage(op,id);
  find('small').textContent=`${agent} · ${root}`;
  for(const p of community){
   const row=append(main,'article','');
   append(row,'strong',p.title+' · '+p.state);
   append(row,'p','Pi 社区包 · 授权仅适用于当前角色');
   if(p.action) append(row,'button','全局卸载').onclick=()=>update('pi-uninstall',p.id);
   if(p.action) append(row,'button',p.action==='pi-disable'?'撤销授权':'启用').onclick=()=>update(p.action,p.id);
  }
  if(!plugins.length&&!community.length) append(main,'p','尚未安装插件。可选择 plugins/demo 试用。');
  for(const p of plugins){
   const row=append(main,'article','');
   const grant=p.grants.find(g=>g.agentId===agent);
   const state=grant?.matches?'已授权':grant?'授权已失效':'未授权';
   append(row,'strong',`${p.id} ${p.version??''} · ${state}`);
   append(row,'p',p.error??(p.apiVersion==='pi'?'Pi · 工具在运行时注册':p.tools.join(' · ')));
   const action=(label,key)=>append(row,'button',label).onclick=()=>update(key,p.id);
   if(grant) action('撤销授权','disable');
   else if(!p.error) action('启用','enable');
   action('全局卸载','uninstall');
  }
 } catch(err){find('output').textContent=err.message;}
 finally{buttons().forEach(b=>b.disabled=false);}
}
find('#add').onclick=()=>update('install');
find('#refresh').onclick=()=>update('list');
update('list');
let searching=false;
find('#market').addEventListener('submit',async event=>{
 event.preventDefault();
 if(searching) return;
 searching=true;
 const hits=find('#hits');
 hits.textContent='正在查询 npm…';
 try {
  const rows=await window.manage('market-search',find('#market input').value.trim());
  hits.textContent=rows.length ? `npm 相关结果 · ${rows.length} 项` : '没有找到带 pi-package 标签的包。';
  for(const item of rows){
   const row=append(hits,'article','');
   append(row,'strong',`${item.name}@${item.version}`);
   append(row,'p',item.description);
   const button=append(row,'button','安装此版本');
   const status=append(row,'span','');
   button.onclick=async()=>{
    button.disabled=true;
    status.textContent='等待确认或安装中…';
    try { status.textContent=await window.manage('market-install',item.token); await update('list'); }
    catch { status.textContent='安装未确认，请检查网络、宿主 SDK 和安装记录。'; }
    finally {button.disabled=false;}
   };
  }
 } catch { hits.textContent='搜索失败，请检查网络或改用英文包名重试。'; }
 finally { searching=false; }
});
