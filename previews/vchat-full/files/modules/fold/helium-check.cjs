'use strict';
const {plan,check,project} = require('./native/helium-desktop.cjs');
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const tmp=path.resolve(require('node:os').tmpdir());
function run(){
  check(process.platform==='win32' && process.arch==='x64' && process.versions.node.split('.')[0]==='24' && !process.versions.electron);
  check(process.argv.length===2 && process.execArgv.length===0 && !process.env.NODE_OPTIONS);
  check(fs.existsSync(path.join(project,'modules/services/chatDataService/bin/win32-x64/vcp_chat_data_service.exe')));
  const root=fs.mkdtempSync(path.join(tmp,'vcpchat-e2-'));
  const identity=fs.lstatSync(root,{bigint:true});
  function sameRoot(){
    const current=fs.lstatSync(root,{bigint:true});
    check(current.isDirectory() && current.dev===identity.dev && current.ino===identity.ino && current.ino!==0n);
  }
  let stage='prepare';
  try{
    const {file,args,options}=plan(root,process.env,process.argv.slice(2));
    check(fs.existsSync(file));
    stage='spawn';
    const result=spawnSync(file,args,{...options,stdio:['ignore','pipe','pipe'],maxBuffer:4*1024*1024,timeout:60000,encoding:'utf8'});
    const steps=(result.stdout||'').split(/\r?\n/).filter(line=>/^HELIUM_CHECK:(?:guard|page|sealed|agent|cds|renderer|drained|closed|denied\d{0,4}|window|network|timeout)$/.test(line)).map(s=>s.slice(13));
    if(steps.length)stage=steps.join('/');
    check(!result.error && !result.signal && result.status===0 && steps.slice(0,4).join('/')==='guard/page/sealed/agent' &&
      steps.slice(4,6).sort().join('/')==='cds/renderer' && steps.length===8 && steps[6]==='drained' && steps[7]==='closed');
    console.log('Offline milestones: '+stage);
    sameRoot();
    stage='cleanup';
    const settings=JSON.parse(fs.readFileSync(path.join(root,'settings.json'),'utf8'));
    check(!settings.vcpApiKey && !settings.vcpServerUrl && !settings.enableDistributedServer && !settings.assistantEnabled);
    const agents=fs.readdirSync(path.join(root,'Agents'));
    check(agents.length===1 && /^_Agent_Helium_\d+$/.test(agents[0]));
    const config=JSON.parse(fs.readFileSync(path.join(root,'Agents',agents[0],'config.json'),'utf8'));
    check(config.model==='aistudio/gemini-helium' && config.topics.length===1 && config.topics[0].id==='default');
    check(!fs.existsSync(path.join(root,'UserData',agents[0],'topics/default/history.json')));
  } finally {
    console.log('Offline check stage: '+stage);
    sameRoot();
    fs.rmSync(root,{recursive:true,maxRetries:6,retryDelay:150});
    check(!fs.existsSync(root));
  }
  console.log('PASS Helium offline: protected page, synthetic seal, Fold agent, CDS, native renderer, drain, temporary root removed. No live mode.');
}
try{run();}catch{console.error('Helium offline check failed. No live fallback.');process.exitCode=78;}
