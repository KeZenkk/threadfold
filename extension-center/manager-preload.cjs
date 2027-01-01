const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('manage',(op,id)=>ipcRenderer.invoke('plugin-manager',op,id));
