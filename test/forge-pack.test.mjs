import test from 'node:test';
import assert from 'node:assert/strict';
import { forgePack } from '../experiments/forge-pack.mjs';
import { ReaderStop } from '../runtime/run-tools.mjs';
const fixture = {version:'v1',targets:[['fn',{path:'a.js', name:'total'}]], files:[
  ['a.js','export function total({count, price=1}) {}'],
  ['b.js',"import {total as sum} from './a.js'; export function cart(){return sum({units:2})} export function dynamic(x){return sum(x)}"]
]};
const options = {projectId:'p',todo:'t',goal:'inspect',constraints:'readonly',scope:'demo'};
const facts = {projectId:'p',todo:'t',state:'ready',operation:'none',version:'v1',symbols:[{ref:'fn',coordinate:'a.js:1'}]};
function setup(snapshot) {
  const grant = new AbortController();
  const pack = forgePack({...options,snapshot,signal:grant.signal},fixture);
  assert.equal(pack.loaded,false);
  return {grant, run:(ref='fn',view='missing')=>pack.readers[0].read({ref,view},new AbortController().signal)};
}
test('project snapshot receives only trusted binding; separate unknowns from candidates',async()=>{
  const {run}=setup(binding=>{assert.deepEqual(binding,{projectId:'p',todo:'t'});return facts});
  const data=JSON.parse(await run());
  assert.deepEqual(data.candidates,[{file:'b.js',line:1,missing:['count']}]);
  assert.equal(data.unknown.length,1);
  assert.equal(JSON.parse(await run('fn','links')).calls.length,2);
});
test('reject stale, ambiguous, blocked or foreign evidence',async()=>{
  for(const delta of [{version:'v2'},{symbols:[...facts.symbols,...facts.symbols]},{state:'review'},{symbols:[{ref:'fn',coordinate:'x:2'}]}]) assert.ok(await setup(()=>({...facts,...delta})).run() instanceof ReaderStop);
  await assert.rejects(setup(()=>({...facts,todo:'other'})).run(),/FORBIDDEN/);
});
test('revocation during snapshot discards result',async()=>{
  const {grant,run}=setup(()=>{grant.abort();return facts});
  await assert.rejects(run(),{name:'AbortError'});
});
