'use strict';
const {interactivePlan,check,project}=require('./native/helium-desktop.cjs');
const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const stages=new Set(['guard','page','input','sealed','agent','renderer','cds','chat','drained','closed','network','timeout','window','denied']);
function report(stage){process.stdout.write('Helium: '+stage+'\n');}
async function run(){
  check(process.platform==='win32' && process.arch==='x64' && process.versions.node.split('.')[0]==='24' && !process.versions.electron);
  check(process.argv.length===2 && !process.execArgv.length && !process.env.NODE_OPTIONS);
  check(fs.existsSync(path.join(project,'modules/services/chatDataService/bin/win32-x64/vcp_chat_data_service.exe')));
  const root=fs.mkdtempSync(path.join(path.resolve(require('node:os').tmpdir()),'vcpchat-e2-'));
  const identity=fs.lstatSync(root,{bigint:true});
  try{
    const {file,args,options}=interactivePlan(root,process.env,[]);
    check(fs.existsSync(file));
    const child=spawn(file,args,{...options,stdio:['ignore','pipe','ignore']});
    const seen=new Set();
    let tail='';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      const lines=(tail+chunk).split(/\r?\n/);
      tail=lines.pop();if(tail.length>80)tail='...';
      for(const line of lines){
        if(!line.startsWith('HELIUM_CHECK:'))continue;
        const stage=line.slice(13);
        if(stages.has(stage)&&!seen.has(stage)){seen.add(stage);report(stage);}
      }
    });
    const [status,signal]=await once(child,'close');
    check(!signal && status===0 && ['input','sealed','agent','cds','chat','drained','closed'].every(k=>seen.has(k)));
  } finally {
    const now=fs.lstatSync(root,{bigint:true});
    check(now.isDirectory() && now.ino!==0n && now.ino===identity.ino && now.dev===identity.dev);
    fs.rmSync(root,{recursive:true,maxRetries:8,retryDelay:180});
    check(!fs.existsSync(root));report('removed');
  }
  report('complete');
}
run().catch(()=>{report('cancelled-or-failed');process.exitCode=78;});
