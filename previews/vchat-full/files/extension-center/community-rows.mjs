import {readdir,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {inspectPi,location,authorizedPi} from '../modules/fold/native/pi-access.mjs';
export async function communityRows(root,agent){
 const dir=join(root,'pi-packages');
 const names=await readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
 const rows=[];
 for(const id of names.sort().filter(n=>/^[a-f0-9]{64}$/.test(n))){
  const row={id,title:id.slice(0,12),state:'校验失败'};
  rows.push(row);
  try{
   const file=await location(root,id,agent).catch(e=>{if(e.code!=='ENOENT')throw e;});
   const granted=file&&await lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
   if(granted)row.action='pi-disable';
   const {record,recordHash}=await inspectPi(root,id);
   row.title=record.name+'@'+record.version;
   if(granted){
    row.state='授权已失效';
    await authorizedPi(root,id,agent,recordHash);
    row.state='已授权';
   }else{row.state='未授权';row.action='pi-enable';}
  }catch{/* Keep invalid packages visible without allowing activation. */}
 }
 return rows;
}
