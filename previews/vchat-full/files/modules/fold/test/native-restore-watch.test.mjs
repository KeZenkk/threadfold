import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
function fixture() {
  const {watchRestore}=require('../native/restore-watch.cjs');
  const wc=Object.assign(new EventEmitter(),{ipc:new EventEmitter(),mainFrame:{url:'file:///main.html'}});
  const changes=[],sent=[];
  wc.send=channel=>sent.push(channel);
  let at=0;
  const watch=watchRestore('file:///main.html',ms=>changes.push([at,ms]),()=>at);
  watch.attach(wc);
  const event={sender:wc,senderFrame:wc.mainFrame};
  const pulse=(time,n,e=event)=>{at=time;wc.ipc.emit('fold:restore-count',e,n);};
  return {wc,changes,sent,pulse,watch,event};
}
test('sealed starts at 35s; actual growth buys another idle interval, never readiness',()=>{
  const {wc,changes,sent,pulse}=fixture();
  assert.deepEqual(changes,[[0,35000]]);
  wc.emit('dom-ready');wc.emit('dom-ready');
  assert.deepEqual(sent,['fold:watch-restore']);
  pulse(32000,545);pulse(40000,655);pulse(70000,1026);
  assert.deepEqual(changes.slice(1),[[32000,35000],[40000,35000],[70000,35000]]);
});
test('unrelated window, subframe, navigation or bad counts cannot refresh a stalled start',()=>{
  const {wc,event,pulse,changes}=fixture();wc.emit('dom-ready');
  pulse(1000,5);pulse(2000,10,{...event,sender:{}});pulse(3000,10,{...event,senderFrame:{...wc.mainFrame}});
  wc.mainFrame.url='file:///other.html';pulse(4000,15);wc.mainFrame.url='file:///main.html';
  for(const count of [null,'15',NaN,0,-1,7.4,Infinity,5,4,5])pulse(32000,count);
  pulse(36000,15);pulse(38000,16);
  assert.deepEqual(changes,[[0,35000],[1000,35000]]);
});
test('an endless series of increments cannot stretch the 15 minute ceiling',()=>{
  const {wc,changes,pulse}=fixture();wc.emit('dom-ready');
  for(let i=1;i<=100;i++)pulse(i*10000,i);
  assert.deepEqual(changes.at(-1),[890000,10000]);
});
test('ready or shutdown detaches both listeners and cannot re-arm a close deadline',()=>{
  for(const loaded of [true,false]){
    const {wc,watch,sent,pulse,changes}=fixture();if(loaded)wc.emit('dom-ready');
    watch.stop();watch.stop();wc.emit('dom-ready');pulse(31000,50);
    assert.equal(sent.length,Number(loaded));assert.deepEqual(changes,[[0,35000]]);
    assert.equal(wc.ipc.listenerCount('fold:restore-count'),0);
  }
});
