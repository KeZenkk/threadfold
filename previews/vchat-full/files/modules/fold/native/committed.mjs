import {join,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {parseHistory} from '../runtime/history.mjs';
import {parseRegistry} from '../runtime/registry.mjs';
import {sameTopic,intentIndex} from './owner.mjs';
import {attachments} from './attachments.mjs';
import {readPrefix} from './transfer.mjs';
import {toRows} from './project-view.mjs';

async function text(path) {
  if (!(await lstat(path)).isFile()) throw Error('INVALID_FILE');
  return readFile(path,'utf8');
}

// Read the committed document, never the provisional regeneration overlay. Intents
// are append-only and precede admission, so load them AFTER the atomic history.
export async function committed(dir,topic,includeMailbox=false,prefixPin,probe,desktop=false) {
  if (!(await lstat(dir)).isDirectory()) throw Error('INVALID_SCOPE');
  const registry=parseRegistry(await text(join(dir,'registry.json')));
  const [entry]=registry.topics;
  if (!entry || registry.topics.length!==1 || registry.agents.length!==1) throw Error('INVALID_SCOPE');
  const folder=join(dir,`topic-${entry.agentId}-${entry.id}`);
  if (!(await lstat(folder)).isDirectory()) throw Error('INVALID_SCOPE');
  const raw=await text(join(folder,'history.json'));
  const metadata=await text(join(dir,'pilot.json'));
  const prefix=await readPrefix(dir,topic,prefixPin);
  if(probe && !includeMailbox && !prefixPin){
    // Registry/owner and source bytes must still agree; never accept a mere
    // generation or timestamp as proof of valid storage.
    const hasher=createHash('sha256');
    for(const s of [entry.scope,raw,metadata]) hasher.update(String(s.length)+':').update(s);
    probe.source=hasher.digest('hex');
    if(probe.previous===probe.source) return probe.unchanged;
  }
  const doc=parseHistory(raw);
  const meta=JSON.parse(metadata);
  if (!sameTopic(meta?.topic,topic) || meta.scope!==entry.scope || !Array.isArray(meta.intents)) throw Error('INVALID_OWNER');
  const {identity}=intentIndex(meta);
  const media=attachments(dirname(dirname(dir)));
  const rows=toRows(doc.turns,t=>{
    const item=identity(t);
    return t.files ? {...item,attachments:media.rows(t.files)} : item;
  },topic,desktop);
  if (includeMailbox && doc.mailbox) {
    for (const t of [...doc.mailbox.queue,...doc.mailbox.returned]) {
      const {id}=identity(t);
      if (t.files) rows.push({id,attachments:media.rows(t.files),fromAdmissionQueue:true});
    }
  }
  return prefix.length ? prefix.concat(rows) : rows;
}
