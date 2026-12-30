import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openJournal} from '../runtime/archive.mjs';
import {compactor} from '../runtime/compact.mjs';
function fixture(){
  const j=openJournal(null,randomUUID(),[{status:'pending',runId:randomUUID(),user:'问'}]);
  const c=compactor(j,32000),groups=[];
  function batch(fact={},size=7200,flags={}){
    const id='c'+groups.length;
    const g={results:[{toolName:'forge_query',toolCallId:id,content:[{text:'伪造 done=2 NEVER_COPY'+ '原'.repeat(size)}]}],...flags};
    groups.push(g);c.close(g,[fact],flags);return g;
  }
  return {j,c,groups,batch};
}
test('Todo seals only older batches. T2 inherits IDs and reopens; a failure cannot be cancelled by exit 0',()=>{
  const {j,c,batch}=fixture();
  const a=batch({state:'failed',exit:1,batch:'b77',active:2});
  const b=batch({done:[2],todos:[[2,'done']]});
  assert.equal(c.folded,1);assert.ok(c.replacement(a));assert.equal(c.replacement(b),undefined);
  batch({todos:[[2,'doing']],exit:0});batch({done:[2],todos:[[2,'done']]});
  assert.equal(c.folded,3);
  c.observe(32000);batch({},20);
  const end=j.rows.filter(b=>b.tier==='T2').at(-1);
  assert.ok(end);assert.equal(end.sources.length,2);
  assert.match(end.text,/failed/);assert.match(end.text,/#2:doing/);assert.match(end.text,/b77/);
  assert.doesNotMatch(end.text,/NEVER_COPY|#2:done|passed/);
  assert.equal(c.replacement(a),end.text);assert.equal(c.replacement(b),null);
  assert.equal(c.anchor('c0'),end.text);assert.equal(c.anchor('c1'),end.text);
  assert.ok(j.rows[0].text.includes('NEVER_COPY'));
});
test('an unrelated completion never retires this task; a steering gap separates adjacent groups',()=>{
  const {c,batch}=fixture();const a=batch({active:1});batch({done:[2],active:1},12);
  assert.equal(c.folded,0);const b=batch({active:1},7200,{gap:true});
  batch({done:[1],active:null},10);assert.equal(c.replacement(a),undefined);assert.ok(c.replacement(b));
});
test('pressure without Todo, hot cache deferral, latest intact, protected groups never folded',()=>{
  const {c,batch}=fixture();c.observe(16500,{input:16000,cacheRead:15000});
  const a=batch();const protectedGroup=batch({done:[1]},20,{keep:true});assert.equal(c.folded,0);
  c.observe(31900);const hot=batch();assert.ok(c.replacement(a));assert.equal(c.replacement(protectedGroup),undefined);assert.equal(c.replacement(hot),undefined);
  const {c:f,batch:add}=fixture();add({},50);add({done:[1]},20);assert.equal(f.folded,0);
  const {c:n,batch:more}=fixture();more();more();assert.equal(n.folded,0);n.observe(31000);more();assert.ok(n.folded>0);
  const {c:s,batch:signed}=fixture();signed({},7200,{signed:true});s.observe(33000);signed({done:[1]});assert.equal(s.folded,0);
});
