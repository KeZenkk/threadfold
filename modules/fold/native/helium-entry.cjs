'use strict';
const {ipcRenderer}=require('electron');
window.addEventListener('DOMContentLoaded',()=>{
  const field=document.querySelector('input'),confirm=document.querySelector('#confirm');
  let done=false;
  function finish(accept){
    if(done)return;
    done=true;
    const bytes=new TextEncoder().encode(accept?field.value:'');
    field.value='';field.disabled=confirm.disabled=true;
    try{ipcRenderer.send('helium:submit',bytes);}finally{bytes.fill(0);}
  }
  document.querySelector('#cancel').onclick=()=>finish(false);
  window.addEventListener('keydown',e=>{if(e.key==='Escape')finish(false);});
  window.addEventListener('pagehide',()=>{field.value='';});
  field.oninput=()=>{confirm.disabled=!/^[!-~]{16,4096}$/.test(field.value);};
  confirm.onclick=()=>{if(!confirm.disabled)finish(true);};
  ipcRenderer.once('helium:scope',(_,text)=>{
    if(done)return;
    document.querySelector('#target').textContent=text;
    field.disabled=false;
  });
},{once:true});
