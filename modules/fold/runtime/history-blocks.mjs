import { deflate, inflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
const seal=pages=>createHash('sha256').update(pages.join('.')).digest('hex');
import { promisify } from 'node:util';
const pack=promisify(deflate);
const PAGE=128, MAX=32*1024*1024;
const invalid=()=>{throw Error('INVALID_HISTORY');};
const seededCaches = new WeakMap();

export function takeSeededPageCache(doc) {
  const cached = doc ? seededCaches.get(doc) : null;
  if (cached) seededCaches.delete(doc);
  return cached ?? [];
}

// v3 is a storage envelope only. All edit/permission checks still see the same
// v2 document. Old readers reject v3 rather than expose just the tail.
export function unpack(doc) {
  if(doc?.version!==3) {
    if(doc && (Object.hasOwn(doc,'pages') || Object.hasOwn(doc,'checksum'))) invalid();
    return doc;
  }
  const {pages,turns,checksum,...rest}=doc;
  if(!Array.isArray(pages)||!pages.length||pages.length>MAX/256||!Array.isArray(turns)||!turns.length||turns.length>PAGE) invalid();
  if(!pages.every(x=>typeof x==='string')||checksum!==seal(pages)) invalid();
  const all=[];
  const seeded=[];
  let left=MAX;
  for(const page of pages){
    if(typeof page!=='string'||page.length>MAX*2||!left) invalid();
    const buf=Buffer.from(page,'base64');
    if(buf.toString('base64')!==page) invalid();
    const {buffer,engine}=inflateSync(buf,{maxOutputLength:left,info:true});
    if(engine.bytesWritten!==buf.length) invalid();
    left-=buffer.length;
    const rows=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(buffer));
    if(!Array.isArray(rows)||rows.length!==PAGE) invalid();
    seeded.push({size:buffer.length,data:page});
    all.push(...rows);
  }
  const unpacked={...rest,version:2,turns:all.concat(turns)};
  seededCaches.set(unpacked,seeded);
  return unpacked;
}

// Only complete pages strictly before the latest turn qualify. A replacement,
// edit or truncation invalidates every changed page. Never retain caller objects.
export async function encode(doc,previous,cache) {
  const {turns,...metadata}=doc;
  const cut=Math.floor((turns.length-1)/PAGE)*PAGE;
  const plain=()=>{const data=JSON.stringify(doc);return {data,next:JSON.parse(data),cache:[]};};
  if(cut<PAGE||cut>MAX/128) return plain();
  const tail=JSON.stringify({...metadata,turns:turns.slice(cut)});
  const fresh=[],pages=[],prefix=[];
  let size=0;
  for(let i=0;i<cut;i+=PAGE){
    const rows=turns.slice(i,i+PAGE),old=cache[i/PAGE];
    if(old && rows.every((r,j)=>r===previous[i+j])){
      pages.push(old); prefix.push(...rows);size+=old.size;
    } else {
      const raw=JSON.stringify(rows);
      size+=Buffer.byteLength(raw);
      fresh.push({index:pages.length,raw});pages.push(null);
      prefix.push(...JSON.parse(raw));
    }
    if(size>MAX)return plain();
  }
  if(size<131072)return plain();
  for(const {index,raw} of fresh){
    const blob=await pack(raw,{level:1});
    pages[index]={size:Buffer.byteLength(raw),data:blob.toString('base64')};
  }
  const end=JSON.parse(tail);
  const blocks=pages.map(x=>x.data);
  const data=JSON.stringify({...end,version:3,pages:blocks,checksum:seal(blocks)});
  const next={...end,turns:prefix.concat(end.turns)};
  if(data.length>=size+tail.length)return {data:JSON.stringify(next),next,cache:[]};
  return {data,next,cache:pages};
}
