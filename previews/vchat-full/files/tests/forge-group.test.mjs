import test from 'node:test';
import assert from 'node:assert/strict';
import {selection,manifest,confirmed} from '../modules/shared/forge-group.mjs';
const request={projectId:'sample',batchId:1,signature:'User',ids:[2,3],requestId:'uuid',dryRun:false};
const row=(nodeId,file)=>({nodeId,file,sourceBefore:'a'.repeat(64),sourceAfter:'b'.repeat(64),expectedHash:'c'.repeat(64),targetHash:'d'.repeat(64)});
const rows=[row(2,'alpha.js'),row(3,'beta.js')];
const files=rows.map(r=>({filePath:r.file,beforeHash:r.expectedHash,afterHash:r.targetHash,op:'edit'}));
test('group strictly identifies source batch and selected edits',()=>{
  assert.deepEqual(selection({...request,ids:[3,2]}).ids,[2,3]);
  for(const bad of [{ids:[]},{ids:[2,2]},{ids:[3,null]},{signature:''},{batchId:0},{projectId:' '},{dryRun:undefined}])assert.throws(()=>selection({...request,...bad}));
  assert.deepEqual(manifest(rows,request.ids),rows);
  for(const bad of [rows.slice(1),[...rows].reverse(),[rows[0],row(3,'alpha.js')],[rows[0],{...rows[1],targetHash:null}]])assert.throws(()=>manifest(bad,request.ids));
});
test('group success requires every selected file, operation identity and versions, independent of row order',()=>{
  const ok={status:'ok',projectId:'sample',batchId:5,requestId:'uuid',operationId:'pf-uuid',files:[...files].reverse()};
  assert.equal(confirmed(ok,{...request,rows}),true);
  for(const bad of [{status:'unknown'},{requestId:'other'},{batchId:null},{projectId:'different'},{operationId:'other'},{files:files.slice(1)},{files:[files[0],files[0]]},{files:[files[0],{...files[1],op:'delete'}]},{files:[files[0],{...files[1],afterHash:'e'.repeat(64)}]}])assert.equal(confirmed({...ok,...bad},{...request,rows}),false);
});
