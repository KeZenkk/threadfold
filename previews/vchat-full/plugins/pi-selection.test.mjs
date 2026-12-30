import test from 'node:test';
import assert from 'node:assert/strict';
import {selectPackages} from './pi-selection.mjs';
for(const reverse of [false,true]) test(`no implicit provider winner (reverse=${reverse})`,async()=>{
  const pins=[['calculator'],['duplicate','other'],['duplicate'],['calculate'],null].map((names,id)=>({id,names}));
  const r=await selectPackages(reverse?pins.reverse():pins,['calculator'],async p=>p.names.map(name=>({name})));
  assert.deepEqual(r.readers,[{name:'calculate'}]);
  assert.deepEqual(r.rejected.filter(x=>x.reason==='conflict').map(x=>x.id).sort(),[0,1,2]);
  assert.deepEqual(r.rejected.filter(x=>x.reason==='unavailable'),[{id:4,reason:'unavailable'}]);
});
