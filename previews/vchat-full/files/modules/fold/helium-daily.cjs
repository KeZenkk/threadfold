'use strict';
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {dailyPlan,check}=require('./native/helium-desktop.cjs');
const profiles=require('./native/daily-profile.cjs');
async function run(){
  check(process.platform==='win32' && process.arch==='x64' && process.versions.node.split('.')[0]==='24' && !process.versions.electron);
  check(process.argv.length===2 && !process.execArgv.length && !process.env.NODE_OPTIONS &&
    !Object.keys(process.env).some(k=>/^VCPCHAT_(FOLD_|APP_DATA_DIR$)/i.test(k)));

  const root=profiles.initialize(process.env);
  const {file,args,options}=dailyPlan(root,process.env,[]);
  const child=spawn(file,args,{...options,stdio:['ignore','pipe','ignore']});
  const pending=new Set(['guard','page','input','sealed','agent','renderer','chat','drained','closed']);
  let tail='';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',chunk=>{
    const lines=(tail+chunk).split(/\r?\n/);
    tail=lines.pop();if(tail.length>80)tail='...';
    for(const line of lines){
      const stage=line.slice(13);
      if(line.startsWith('HELIUM_CHECK:') && pending.delete(stage))console.log('Daily: '+stage);
    }
  });
  const [status,signal]=await once(child,'close');
  check(!signal && status===0 && !pending.size && profiles.inspect(root,process.env).ready);
  console.log('Daily: retained');
}
run().catch(()=>{console.error('Daily: cancelled-or-failed');process.exitCode=78;});
