import {extname} from 'node:path';

const formats = new Map([
  ['.png',['image/png']], ['.jpg',['image/jpeg']], ['.jpeg',['image/jpeg']],
  ['.webp',['image/webp']], ['.gif',['image/gif']], ['.txt',['text/plain']],
  ['.md',['text/plain','text/markdown']], ['.json',['application/json','text/plain']],
  ['.csv',['text/csv','text/plain']], ['.log',['text/plain']],
]);
export function validFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length>8) return false;
  let bytes=0;
  for (const f of files) {
    if (!f || typeof f!=='object' || Object.keys(f).length!==4 ||
        typeof f.name!=='string' || !/^[^<>:"/\\|?*\p{Cc}]{1,180}$/u.test(f.name) ||
        !formats.get(extname(f.name).toLowerCase())?.includes(f.type) ||
        typeof f.hash!=='string' || !/^[a-f0-9]{64}$/.test(f.hash) ||
        !Number.isSafeInteger(f.size) || f.size<1 || f.size>(f.type.startsWith('image/')?4_000_000:65536)) return false;
    bytes+=f.size;
  }
  return bytes<=6_000_000;
}
export const fileKey=({name,type,size,hash})=>JSON.stringify([name,type,size,hash]);
export const sameFiles=(a,b)=>a===b || (Array.isArray(a) && Array.isArray(b) && a.length===b.length && a.every((f,i)=>fileKey(f)===fileKey(b[i])));
