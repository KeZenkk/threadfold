import test from 'node:test';
import a from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import * as fs from 'node:fs/promises';

const exe=createRequire(import.meta.url)('electron');
const entry=fileURLToPath(new URL('./helium-electron.cjs',import.meta.url));
const prefix='E2B1-FAKE-ONLY-9a7c5d-';
function scan(bytes){
  for(const encoding of ['utf8','utf16le'])a(!bytes.includes(Buffer.from(prefix,encoding)),'credential residue');
}
for(const mode of ['drain','quit','cancel','close','mismatch','exhaust','foreign','quitPending'])test('E2-B1 protected entry: '+mode,{timeout:38000},async()=>{
  a.equal(process.platform,'win32');
  const root=await fs.mkdtemp(join(tmpdir(),'vcpchat-e2-'));
  try{
    const env={VCPCHAT_APP_DATA_DIR:root,E2B1_CASE:mode};
    for(const key of ['SystemRoot','WINDIR','SystemDrive','USERPROFILE','APPDATA','LOCALAPPDATA','TMP','TEMP','ComSpec'])env[key]=process.env[key];
    const child=spawnSync(exe,['--user-data-dir='+root,'--disable-background-networking','--noerrdialogs','--mute-audio',entry],
      {env,windowsHide:true,timeout:27000,stdio:['ignore','pipe','pipe']});
    scan(child.stdout);scan(child.stderr);
    const status=await fs.readFile(join(root,'phase.txt'),'utf8');
    scan(Buffer.from(status));
    a.equal(child.status,0,'Electron phase: '+status);
    a.equal(status,'PASS '+mode);
    let files=0;
    for(const f of await fs.readdir(root,{recursive:true})){
      const path=join(root,f);
      if((await fs.lstat(path)).isFile()){scan(await fs.readFile(path));files++;}
    }
    a(files>1);
    console.log(mode,'exit',child.status,'files checked',files,'no canary');
  }finally{await fs.rm(root,{recursive:true,maxRetries:5});}
  await a.rejects(fs.stat(root),{code:'ENOENT'});
});
