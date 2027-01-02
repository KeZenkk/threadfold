import { createHash, randomUUID } from 'node:crypto';
const textVersion=(user,assistant)=>createHash('sha256').update(JSON.stringify([user,assistant])).digest('hex');
export function coveredHash(turns, runIds) {
  const byId = new Map(turns.map(t => [t.runId, t]));
  const rows = [];
  for (const id of runIds) {
    const t = byId.get(id);
    if (!t || !canReplay(t)) return null;
    rows.push([id, textVersion(t.user, t.assistant)]);
  }
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}
import {archiveStore} from './archive.mjs';
import { encode, unpack, takeSeededPageCache } from './history-blocks.mjs';
import {validReport,validRetries} from './upstream.mjs';
import {validFiles,sameFiles} from './file-refs.mjs';
import { validCards } from './tool-cards.mjs';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import sharedHistory from '../../services/winHistory/reader.cjs';

export const isId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const isText = value => typeof value === 'string' && /\S/.test(value);
// Keep the v1 history reader compatible with old turns. New answers need
// something beyond whitespace, controls and invisible formatting characters.
export const isReplyText = value => typeof value === 'string' && /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(value);
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const isImage = value => Boolean(
  value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === 3 &&
  typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 256 &&
  IMAGE_MIMES.has(value.mimeType) &&
  typeof value.data === 'string' && value.data.length > 0 && value.data.length <= 6_000_000 &&
  value.data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value.data)
);
export const hasImages = list => Array.isArray(list) && list.length >= 1 && list.length <= 8 && list.every(isImage);
export function sameImages(left, right) {
  const a = left?.length ? left : null;
  const b = right?.length ? right : null;
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((img, i) => img.name === b[i].name && img.mimeType === b[i].mimeType && img.data === b[i].data);
}

function validUserTurn(t) {
  if (t.files!==undefined) return !Object.hasOwn(t,'images') && validFiles(t.files) && (isText(t.user) || t.user==='');
  const withImages = Object.hasOwn(t, 'images');
  if (withImages && !hasImages(t.images)) return false;
  return isText(t.user) || (withImages && t.user === '');
}

// Text replay follows the surviving messages; receipts and summaries need an intact pair.
const stoppedReply = t => t.status === 'cancelled' && !!(t.partial || t.cards?.length);
const replayableText = t => !t.background && !t.images && (
  t.status === 'failed' || stoppedReply(t) ? !t.userRemoved : !t.partial && (t.status === 'completed' || t.status === 'unanswered'));
const canReplay = t => replayableText(t) && !t.userRemoved && t.status === 'completed';
export function canRegenerate(t) {
  return !!t && !t.background && !t.userRemoved && !t.images && (t.status === 'completed' || t.status === 'failed' || stoppedReply(t));
}
// Never project the previous answer, its tool calls or diagnostics into a replacement.
function replacementBase(turn) {
  const {assistant,assistantUpdatedAt,assistantStamp,cards,partial,toolFailure,upstream,retryLog,...base}=turn;
  return base;
}
export {parse as parseHistory};
function parse(raw) {
  return validateDocument(unpack(JSON.parse(raw)));
}
function validStamp(s) {
  return s === undefined || (s !== null && typeof s === 'object' && Object.keys(s).length === 2 &&
    typeof s.name === 'string' && s.name.length > 0 && s.name.length <= 180 &&
    Number.isSafeInteger(s.at) && s.at > 0 && s.at <= 8640000000000000);
}
// Sealed bytes are never part of renderer snapshots or ordinary transcript rows.
function eligibleInk(doc, allowed) {
  if (!Array.isArray(doc.inkPackets) || doc.inkPackets.length > 128) return [];
  let bytes = 0;
  return doc.inkPackets.filter(p => allowed.has(p?.runId) && typeof p.data === 'string' &&
    (bytes += p.data.length) <= 262144 && /^[A-Za-z0-9+/]+=*$/.test(p.data))
    .map(({runId,data})=>({runId,data}));
}
// Receipts follow surviving conversation runs, not replay.runs (which may be
// cleared by endpoint/credential changes). Edit, delete, regenerate and revoke
// still drop them by runId.
function survivingInkIds(turns, replacement) {
  return new Set(turns.filter(t => (canReplay(t) || (stoppedReply(t) && replayableText(t))) && t.runId !== replacement?.target).map(t => t.runId));
}
export const MAX_CHECKPOINT_RUNS = 1024;
function validCheckpointShape(cp) {
  if (!cp || typeof cp !== 'object' || Array.isArray(cp)) return false;
  if (!isId(cp.id) || !['C1', 'C2'].includes(cp.tier)) return false;
  if (!Array.isArray(cp.coveredRuns) || !cp.coveredRuns.length || cp.coveredRuns.length > MAX_CHECKPOINT_RUNS) return false;
  if (!cp.coveredRuns.every(isId) || new Set(cp.coveredRuns).size !== cp.coveredRuns.length) return false;
  if (typeof cp.coveredHash !== 'string' || !/^[a-f0-9]{64}$/.test(cp.coveredHash)) return false;
  if (cp.parentIds !== undefined && (!Array.isArray(cp.parentIds) || cp.parentIds.length > 64 || !cp.parentIds.every(isId))) return false;
  if (typeof cp.summary !== 'string' || !isReplyText(cp.summary) || Buffer.byteLength(cp.summary, 'utf8') > 65536) return false;
  if (!Number.isSafeInteger(cp.sourceTokens) || cp.sourceTokens < 1 ||
      !Number.isSafeInteger(cp.summaryTokens) || cp.summaryTokens < 1 || cp.summaryTokens >= cp.sourceTokens) return false;
  if (!Number.isSafeInteger(cp.createdAt) || cp.createdAt < 1 || cp.createdAt > 8640000000000000) return false;
  return true;
}
function normalizeCheckpoint(cp) {
  return {
    id: cp.id,
    tier: cp.tier,
    coveredRuns: [...cp.coveredRuns],
    coveredHash: cp.coveredHash,
    ...(cp.parentIds?.length ? { parentIds: [...cp.parentIds] } : {}),
    summary: cp.summary,
    sourceTokens: cp.sourceTokens,
    summaryTokens: cp.summaryTokens,
    createdAt: cp.createdAt,
  };
}
// Derived cross-turn checkpoints never outlive replay authorization, edits, deletes or regeneration.
function eligibleCheckpoints(list, turns, allowed, edited) {
  if (!Array.isArray(list) || !list.length) return [];
  const order = new Map();
  for (let i = 0; i < turns.length; i++) order.set(turns[i].runId, i);
  const seen = new Set();
  const out = [];
  let bytes = 0;
  for (const cp of list) {
    if (!validCheckpointShape(cp)) continue;
    if (cp.coveredRuns.some(id => !allowed.has(id) || edited?.has(id) || seen.has(id))) continue;
    let prev = -1, ordered = true;
    for (const id of cp.coveredRuns) {
      const idx = order.get(id);
      if (idx === undefined || idx <= prev) { ordered = false; break; }
      prev = idx;
    }
    if (!ordered) continue;
    if (coveredHash(turns, cp.coveredRuns) !== cp.coveredHash) continue;
    const size = Buffer.byteLength(cp.summary, 'utf8');
    if (out.length >= 16 || bytes + size > 262144) continue;
    bytes += size;
    for (const id of cp.coveredRuns) seen.add(id);
    out.push(normalizeCheckpoint(cp));
  }
  return out;
}
const verifiedTurns = new WeakSet();
// Only these public codes may accompany a failed tool turn. Never persist error text.
const toolFailureCodes = new Set(['HTTP_503','INCOMPLETE','TIMEOUT','TOOL_EXECUTION_FAILED']);

function validateDocument(doc) {
  const ids = new Set();
  const valid = (doc?.version === 1 || doc?.version === 2) && Array.isArray(doc.turns) &&
    Number.isSafeInteger(doc.revision) && doc.revision >= 0 &&
    (doc.version === 2 || doc.revision === doc.turns.length * 2 - Number(doc.turns.at(-1)?.status === 'pending')) &&
    doc.turns.every((t, i) => {
      if (doc.version === 2 && t && verifiedTurns.has(t) && t.status !== 'pending') {
        if (ids.has(t.requestId) || ids.has(t.runId)) return false;
        ids.add(t.requestId).add(t.runId);
        return true;
      }
      if (!isId(t?.requestId) || !isId(t.runId) || ids.has(t.requestId) || ids.has(t.runId) ||
          t.requestId === t.runId || !validStamp(t.assistantStamp)) return false;
      if (doc.version === 1 && (t.sourceHash !== undefined || t.userRemoved !== undefined)) return false;
      if (t.background!==undefined && (doc.version!==2 || t.background!==true || t.files || t.images)) return false;
      if (t.files!==undefined && (doc.version!==2 || t.userRemoved)) return false;
      if(t.retryLog!==undefined && (!validRetries(t.retryLog) || !['failed','completed','cancelled'].includes(t.status)))return false;
      if (t.upstream !== undefined && (t.status!=='failed' || !validReport(t.upstream))) return false;
      if (t.toolFailure !== undefined && (t.status !== 'failed' || !t.cards?.length || !toolFailureCodes.has(t.toolFailure))) return false;
      if (t.cards !== undefined && (doc.version !== 2 || !validCards(t.cards) ||
          !['completed','failed','cancelled'].includes(t.status) ||
          (t.status === 'completed' && t.cards.some(c=>c.state === 'cancelled')))) return false;
      if (t.sourceHash !== undefined && !/^[a-f0-9]{64}$/.test(t.sourceHash)) return false;
      if (t.userRemoved !== undefined) {
        if (t.userRemoved !== true || t.user !== '' || t.images || !t.sourceHash || !(t.assistant || t.partial || t.cards || t.status === 'failed')) return false;
      } else if (!validUserTurn(t)) return false;
      ids.add(t.requestId).add(t.runId);
      if (t.status === 'unanswered') return doc.version === 2 && !t.userRemoved && !('assistant' in t || 'partial' in t);
      if (Object.hasOwn(t, 'partial') && (!(t.status === 'failed' || (doc.version === 2 && t.status === 'cancelled')) || !isText(t.partial))) return false;
      if (t.status === 'completed') return isText(t.assistant) || (t.assistant==='' && !!t.cards?.length);
      return !Object.hasOwn(t, 'assistant') && (['failed', 'cancelled', 'interrupted'].includes(t.status) ||
        (t.status === 'pending' && i === doc.turns.length - 1));
    });
  if (!valid || (doc.admission!==undefined && (doc.version!==2 || !isId(doc.admission)))) throw new Error('INVALID_HISTORY');
  if (doc.mailbox !== undefined) {
    const box = doc.mailbox;
    if (doc.version !== 2 || !Array.isArray(box?.queue) || !Array.isArray(box.returned) ||
        typeof box.paused !== 'boolean' || box.queue.length > 100) throw Error('INVALID_MAILBOX');
    for (const e of [...box.queue, ...box.returned]) {
      if (!isId(e?.requestId) || ids.has(e.requestId) || Object.hasOwn(e,'images') || !validUserTurn(e) || e.user.length > 16384) throw Error('INVALID_MAILBOX');
      ids.add(e.requestId);
    }
  }
  if (doc.replay !== undefined) {
    const r = doc.replay;
    if (doc.version !== 2 || !Number.isSafeInteger(r?.epoch) || r.epoch < 1 ||
        typeof r.binding !== 'string' || !/^[a-f0-9]{64}$/.test(r.binding) || typeof r.revoked !== 'boolean' ||
        !Array.isArray(r.runs) || !Array.isArray(r.queue) || (r.revoked && (r.runs.length || r.queue.length))) throw Error('INVALID_REPLAY');
    if (r.policy!==undefined && ![r.policy,r.preset].every(v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v))) throw Error('INVALID_REPLAY');
    const eligible = new Set(doc.turns.filter(replayableText).map(t=>t.runId));
    const waiting = new Set(doc.mailbox?.queue.map(e=>e.requestId));
    if (!r.runs.every(id=>eligible.delete(id)) || !r.queue.every(id=>waiting.delete(id))) throw Error('INVALID_REPLAY');
  }
  if (doc.checkpoints !== undefined) {
    if (doc.version !== 2 || !Array.isArray(doc.checkpoints) || doc.checkpoints.length > 16 ||
        !doc.checkpoints.every(validCheckpointShape)) throw Error('INVALID_HISTORY');
  }
  if ('replacement' in doc) {
    const r = doc.replacement;
    const old = doc.turns[r?.index];
    if (doc.version !== 2 || !validStamp(r?.assistantStamp) || !Number.isSafeInteger(r?.index) || !isId(r.runId) || ids.has(r.runId) ||
        !canRegenerate(old) || old.runId !== r.target ||
        doc.turns.at(-1)?.status === 'pending') throw Error('INVALID_HISTORY');
  }
  if (doc.version === 2) {
    for (const t of doc.turns) {
      if (t.status !== 'pending') verifiedTurns.add(t);
    }
  }
  return doc;
}

// Only the main process opens one handle per registered topic. The directory
// is created once; a missing file inside an existing directory is not a new chat.
export async function openHistory(dir, io = fs, {compact=false, assistantName, daily=false, stopAdmission} = {}) {
  // One per admitted run, never the question time, edit time or save-retry time.
  function stamp() {
    const name = assistantName?.();
    return name ? { assistantStamp: { name, at: Date.now() } } : {};
  }
  let pageCache=[];
  const path = join(dir, 'history.json');
  try {
    await io.mkdir(dir, { mode: 0o700 });
    await io.writeFile(path, JSON.stringify({ version: 1, revision: 0, turns: [] }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  async function load(file=path) {
    const stat = await io.lstat(file);
    if (!stat.isFile()) throw new Error('INVALID_HISTORY');
    return io.readFile(file, 'utf8');
  }
  let raw = await load();
  let doc = parse(raw);
  pageCache = takeSeededPageCache(doc);
  let writing = false;
  const mailbox = () => structuredClone(doc.mailbox ?? {queue:[], returned:[], paused:false});
  // Serialize terminal commits with queue actions. Read the latest doc *inside* each job.
  let tailWrite = Promise.resolve();
  const serial = op => (...args) => {
    const result = tailWrite.then(() => op(...args));
    tailWrite = result.then(() => undefined, () => undefined);
    return result;
  };
  // No restored permissions unless the trusted host explicitly opens this binding.
  let bound = false;
  let recoveringRun;
  const originals=daily && io===fs ? archiveStore(dir) : null;
  if(originals)await originals.prune(doc.replay?.runs??[]);
  const archive=originals && {
    load:async(id,grant)=>{
      const allowed=()=>bound && doc.replay.runs.includes(id);
      if(!allowed())return [];
      const turn=doc.turns.find(t=>t.runId===id);
      const rows=await originals.load(id,grant,textVersion(turn.user,turn.assistant));
      return allowed()&&turn===doc.turns.find(t=>t.runId===id)?rows:[];
    },
  };
  function retain(turns, box, addedRun, addedQueue) {
    const prior = doc.replay;
    if (!prior || prior.revoked) return prior;
    const keep = new Set(prior.runs), waiting = new Set(prior.queue);
    const before = !bound && turns !== doc.turns ? new Map(doc.turns.map(t=>[t.runId,t])) : null;
    if (addedRun && (bound || addedRun === recoveringRun)) keep.add(addedRun);
    if (bound && addedQueue) waiting.add(addedQueue);
    const runs = turns.filter(t=>{
      if (!keep.has(t.runId) || !replayableText(t)) return false;
      const old = before?.get(t.runId);
      return !before || (old?.user === t.user && old.assistant === t.assistant && sameFiles(old.files,t.files));
    }).map(t=>t.runId);
    return { ...prior, runs, queue:(box?.queue ?? []).map(e=>e.requestId).filter(id=>waiting.has(id)) };
  }
  async function commit(turns, replacement, box = doc.mailbox, revision = doc.revision + 1, change = {}) {
    if (writing) throw new Error('BUSY');
    const replay = change.grant ?? retain(turns, box, change.completed ?? change.incomplete, change.queued);
    // Enqueue and direct begin are admission points. Queue promotion is not a second admission.
    const admission=change.queued ?? change.admitted ?? doc.admission;
    const record={version:2,revision,turns,replacement,mailbox:box,replay,admission};
    if (replay && !replay.revoked && (doc.inkPackets || change.ink)) {
      // Until headers arrive the old reply still owns its evidence.
      const allowed = survivingInkIds(turns);
      const packets = eligibleInk(doc, allowed).filter(p=>!change.edited?.has(p.runId));
      const owner = change.completed ?? change.incomplete;
      if (change.ink && change.ink.runId === owner && allowed.has(owner)) packets.push(change.ink);
      if (packets.length) record.inkPackets = packets.slice(-128);
    }
    if (replay && !replay.revoked && (doc.checkpoints || change.checkpoint)) {
      const allowed = new Set(replay.runs);
      let list = eligibleCheckpoints(doc.checkpoints, turns, allowed, change.edited);
      if (change.checkpoint) {
        const nextCp = normalizeCheckpoint(change.checkpoint);
        if (!validCheckpointShape(nextCp)) throw Error('INVALID_CHECKPOINT');
        const nextSet = new Set(nextCp.coveredRuns);
        const kept = [];
        for (const existing of list) {
          const overlap = existing.coveredRuns.filter(id => nextSet.has(id)).length;
          if (overlap === 0) kept.push(existing);
          else if (overlap !== existing.coveredRuns.length) throw Error('CHECKPOINT_OVERLAP');
        }
        list = eligibleCheckpoints([...kept, nextCp], turns, allowed, change.edited);
        if (!list.some(c => c.id === nextCp.id)) throw Error('INVALID_CHECKPOINT');
      }
      if (list.length) record.checkpoints = list;
    }
    const packed=compact && turns.length>128 ? await encode(record,doc.turns,pageCache) : null;
    const data=packed?.data ?? JSON.stringify(record);
    const next=packed ? validateDocument(packed.next) : parse(data);
    const tmp = path + '.' + randomUUID() + '.tmp';
    writing = true;
    let waited = false;
    try {
      await io.writeFile(tmp, data, { flag: 'wx', mode: 0o600, flush: true });
      // Wait only for publication, never repeat a model call, serialization or write.
      // This budget belongs to one history (not the shared catalog).
      // Queue returns, final saves and revocation can also carry a pending turn.
      // Only an actual submission/promotion/replacement should yield to shutdown.
      const admitting = change.starting || change.queued;
      const deadline = performance.now()+6000;
      let blocked;
      for (let attempt = 0; ; attempt++) {
        if (daily && attempt && await load(tmp) !== data) throw Error('HISTORY_CHANGED');
        if (await load() !== raw) throw new Error('HISTORY_CHANGED');
        if (daily && attempt && admitting && stopAdmission?.()) throw Error('CLOSED');
        // Only on a native daily rename failure and after revalidating both files.
        if (blocked && await sharedHistory.withSharedReader(tmp, path, blocked)) break;
        try { await io.rename(tmp, path); break; }
        catch (error) {
          const disk = await load();
          if (disk === data) break;
          if (disk !== raw) throw Error('HISTORY_CHANGED');
          if (process.platform !== 'win32' || !['EPERM','EBUSY'].includes(error.code)) throw error;
          if (daily && io === fs) blocked = error;
          const remaining = daily ? deadline-performance.now() : Infinity;
          if (attempt >= (daily ? 18 : 4) || remaining <= 0) throw error;
          const delay = Math.min(15 * 2 ** attempt, 600, Math.ceil(remaining));
          waited = true;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
      // Retain only removes IDs, except for one new completion (including regeneration).
      const prune=originals && doc.replay?.runs.length && (change.edited?.size || replay.runs.length < doc.replay.runs.length + Number(!!change.completed));
      const finalized = doc.turns.at(-1)?.status === 'pending' && next.turns.at(-1)?.status !== 'pending';
      raw = data;
      doc = next;
      if (finalized) await clearRecovery();
      // Publication cannot be rolled back by a failed unlink. Retry cleanup on open.
      if(prune)await originals.prune(replay.runs.filter(id=>!change.edited?.has(id))).catch(()=>console.warn('[Fold] original cleanup pending'));
      pageCache=packed?.cache ?? [];
      if (daily && waited && change.starting) return { delayedAdmission: true };
    } finally {
      await io.rm(tmp, { force: true }).catch(() => {});
      writing = false;
    }
  }
  // Do not repack the conversation or advance the UI revision on each flush.
  const recovery = join(dir, 'reply.recovery.json');
  async function clearRecovery() {
    await io.rm(recovery,{force:true}).catch(()=>console.warn('[Fold] reply cleanup pending'));
  }
  async function readRecovery(tail) {
    let row;
    try { row = JSON.parse(await load(recovery)); }
    catch (e) {
      if (e.code === 'ENOENT') return;
      if (!(e instanceof SyntaxError)) throw e;
    }
    if (tail?.status === 'pending' && row?.runId === tail.runId && row.revision === doc.revision &&
        typeof row.text === 'string' && (row.cards === undefined || validCards(row.cards))) return row;
    await clearRecovery();
  }
  const history = {
    archive,
    async arrived(runId, revision) {
      if (revision !== doc.revision || doc.replacement?.runId !== runId) throw Error('CONFLICT');
      // Publish the already visible pending projection, not another admission.
      await commit(history.read().turns, undefined, doc.mailbox, revision);
    },
    async saveDraft(runId, revision, text, cards, ink) {
      const tail = doc.turns.at(-1);
      if (doc.replacement || doc.revision !== revision || tail?.status !== 'pending' || tail.runId !== runId) return;
      const grant = bound && !doc.replay?.revoked && !tail.images && !tail.background ? doc.replay : null;
      const data = JSON.stringify({runId,revision,text,cards,...(grant && {binding:grant.binding,epoch:grant.epoch,ink})});
      const tmp = recovery + '.' + randomUUID() + '.tmp';
      try {
        await io.writeFile(tmp,data,{flag:'wx',mode:0o600,flush:true});
        await io.rename(tmp,recovery);
      } finally { await io.rm(tmp,{force:true}).catch(()=>{}); }
    },
    get revision() { return doc.revision; },
    get admission() { return doc.admission ?? null; },
    // A deletion filter only. Never grant access to IDs by enumerating this set.
    retainedIds({replayOnly = false} = {}) {
      const ids = new Set();
      for (const t of doc.turns) if (!replayOnly || replayableText(t)) ids.add(t.runId);
      return ids;
    },
    // Bounded projections for post-commit effects. Never expose the live document.
    lastCommitted(id) {
      const last=doc.turns.at(-1);
      return !doc.replacement && last?.runId===id && last.status!=='pending' ? structuredClone(last) : null;
    },
    titlePairs(allowed) {
      const pairs=[];
      if (doc.replacement) return pairs;
      for (let i=doc.turns.length-1; i>=0 && pairs.length<2; i--) {
        const t=doc.turns[i];
        if (canReplay(t) && !t.files && allowed(t.runId)) pairs.unshift(structuredClone(t));
        else if (i===doc.turns.length-1) break;
      }
      return pairs;
    },
    mailbox,
    // Trusted port calls once before exposing the session. No implicit backfill.
    async bindReplay({binding,epoch,revoked,policy}) {
      if (bound || doc.replacement || doc.turns.at(-1)?.status === 'pending') throw Error('BUSY');
      const old = doc.replay;
      if (old && (old.epoch > epoch || (old.epoch === epoch &&
          (old.revoked || old.policy!==policy || (policy===undefined && old.binding!==binding))))) return null;
      if (revoked || !old || epoch > old.epoch) {
        await commit(doc.turns, undefined, doc.mailbox, doc.revision,
          {grant:{binding,epoch,revoked,runs:[],queue:[],...(policy===undefined?{}:{policy,preset:policy})}});
      }
      bound = !revoked;
      return bound ? [...doc.replay.runs] : null;
    },
    // Only an explicitly bound multi-model policy may change selection. Never
    // reassign a queued prompt or let a regeneration authorize an older turn.
    async selectReplay({policy,binding,legacyBinding,preset,existingOnly}) {
      const old=doc.replay;
      if (!bound || !policy || old?.policy!==policy || old.revoked || doc.replacement ||
          doc.turns.at(-1)?.status==='pending') return null;
      if (old.binding!==binding || old.preset!==preset) {
        const sameScope=old.binding===binding || old.binding===legacyBinding;
        if (doc.mailbox?.queue.length || (existingOnly && !sameScope)) return null;
        const runs=sameScope ? old.runs : [];
        await commit(doc.turns,undefined,doc.mailbox,doc.revision,{grant:{...old,binding,preset,runs,queue:[]}});
      }
      return [...doc.replay.runs];
    },
    async revokeReplay() {
      if (!bound) throw Error('FORBIDDEN');
      await commit(doc.turns, doc.replacement, doc.mailbox, doc.revision,
        {grant:{...doc.replay,revoked:true,runs:[],queue:[]}});
      bound = false;
    },
    inkPackets() {
      if (!bound || doc.replay.revoked) return undefined;
      return doc.inkPackets ? eligibleInk(doc,survivingInkIds(doc.turns,doc.replacement)) : [];
    },
    checkpoints() {
      if (!bound || doc.replay.revoked) return [];
      return doc.checkpoints ? eligibleCheckpoints(doc.checkpoints, doc.turns, new Set(doc.replay.runs)) : [];
    },
    async commitCheckpoint(revision, checkpoint, { allowPendingRunId } = {}) {
      if (!bound || doc.replay.revoked) throw Error('FORBIDDEN');
      if (revision !== doc.revision || doc.replacement) throw Error('CONFLICT');
      const tail = doc.turns.at(-1);
      if (tail?.status === 'pending') {
        if (!allowPendingRunId || tail.runId !== allowPendingRunId) throw Error('CONFLICT');
      }
      if (allowPendingRunId && checkpoint?.coveredRuns?.includes(allowPendingRunId)) throw Error('INVALID_CHECKPOINT');
      await commit(doc.turns, undefined, doc.mailbox, doc.revision, { checkpoint });
      return history.checkpoints();
    },
    get requiresGrant() { return !!doc.replay; },
    permitsQueue(id) { return !doc.replay || (bound && doc.replay.queue.includes(id)); },
    async promoteInputs(runId, revision, text, cards, signal) {
      const box=mailbox(), last=doc.turns.at(-1);
      if(signal.aborted || box.paused || doc.replacement || last?.runId!==runId || last.status!=='pending' || doc.revision!==revision) return;
      const entries=[];
      while(box.queue.length){
        const e=box.queue[0];
        if(e.background || e.files?.length || !history.permitsQueue(e.requestId))break;
        entries.push(box.queue.shift());
      }
      if(!entries.length)return;
      // Keep the execution id on the live tail. Earlier rows are immutable history only.
      const prior={...last,runId:randomUUID(),status:'unanswered'};
      if(cards?.length || isReplyText(text)) Object.assign(prior,{status:'completed',assistant:text, ...(cards?.length?{cards}:{})});
      const rows=[prior,...entries.slice(0,-1).map(({requestId,user})=>({requestId,user,runId:randomUUID(),status:'unanswered'}))];
      const {requestId,user}=entries.at(-1);
      const turns=[...doc.turns.slice(0,-1),...rows,{requestId,user,runId,status:'pending',...stamp()}];
      const grant=retain(turns,box);
      const replayIds=grant && bound && !grant.revoked ? rows.filter(replayableText).map(t=>t.runId) : [];
      if(replayIds.length)grant.runs.push(...replayIds);
      await commit(turns,undefined,box,revision+1,{grant});
      return {entries,replayIds};
    },
    async updateMailbox(action, value) {
      const box = mailbox();
      if (action === 'enqueue') {
        if (box.queue.length >= 100) throw Error('QUEUE_FULL');
        box.queue.push(value);
        if (doc.turns.at(-1)?.status === 'failed' && !doc.replacement) box.paused = true;
      } else if (action === 'withdraw') {
        if(box.queue.some(e=>e.requestId===value&&e.background))throw Error('FORBIDDEN');
        const index = box.queue.findIndex(e => e.requestId === value);
        if (index < 0) throw Error('STALE_ENTRY');
        box.returned.push(...box.queue.splice(index,1));
        if (!box.queue.length) box.paused = false;
      } else if (action === 'confirm-returned') {
        const ids = new Set(value);
        box.returned = box.returned.filter(e => !ids.has(e.requestId));
        if (box.returned.length === doc.mailbox?.returned.length || !doc.mailbox) return;
      } else if (action === 'resume' || action === 'pause') {
        box.paused = action === 'pause' && !!box.queue.length;
      } else throw Error('INVALID');
      await commit(doc.turns, doc.replacement, box, doc.revision,
        {queued:action === 'enqueue' ? value.requestId : undefined});
    },
    peek() {
      if (!doc.replacement) return { version: doc.version, revision: doc.revision, turns: doc.turns };
      return history.read();
    },
    read() {
      // The committed answer and tail stay on disk while a replacement is running.
      if (!doc.replacement) return { version:doc.version, revision:doc.revision, turns:structuredClone(doc.turns) };
      const { index, runId } = doc.replacement;
      const base = replacementBase(doc.turns[index]);
      if (doc.replacement.assistantStamp) base.assistantStamp = doc.replacement.assistantStamp;
      return structuredClone({ version: 2, revision: doc.revision,
        turns: [...doc.turns.slice(0,index), { ...base, runId, status:'pending' }] });
    },
    async revise(revision, turns, admitted, queued) {
      if (revision !== doc.revision || doc.replacement || doc.turns.at(-1)?.status === 'pending') throw Error('CONFLICT');
      const box=mailbox();
      if (admitted!==undefined) {
        if(!isId(admitted)||turns.at(-1)?.requestId!==admitted||turns.at(-1)?.status!=='unanswered'||!!box.queue.length!==queued) throw Error('INVALID');
        if(queued && (box.paused||box.queue[0]?.requestId!==admitted||!box.queue[0].background||box.queue.shift().user!==turns.at(-1).user))throw Error('QUEUE_ORDER');
      }
      const edited=new Set();
      if((originals || doc.inkPackets || doc.checkpoints) && admitted===undefined){
        const old=new Map(doc.turns.map(t=>[t.runId,t]));
        for(const t of turns){
          const prior=old.get(t.runId);
          if(prior && (t.user!==prior.user || t.assistant!==prior.assistant || t.partial!==prior.partial))edited.add(t.runId);
        }
      }
      await commit(turns,undefined,queued?box:doc.mailbox,doc.revision+1,{admitted:queued?undefined:admitted,edited});
    },
    async regenerate(revision, target, runId) {
      const index = doc.turns.findIndex(t => t.runId === target);
      if (revision !== doc.revision || doc.replacement || index < 0) throw Error('CONFLICT');
      await commit(doc.turns, { index, runId, target, ...stamp() }, doc.mailbox, doc.revision+1, {starting:true});
    },
    receipt(requestId, user, images, files) {
      const prior = doc.turns.find(t => t.requestId === requestId);
      if (!prior) return;
      if (prior.user !== user || !sameImages(prior.images, images) || !sameFiles(prior.files,files)) return { error: 'CONFLICT' };
      return { runId: prior.runId, revision: doc.revision, status: prior.status };
    },
    async begin({ requestId, user, images, files, revision, background }, runId) {
      const validPayload = files!==undefined ? images===undefined && validUserTurn({user,files}) : images === undefined
        ? isText(user)
        : (hasImages(images) && (isText(user) || user === ''));
      if (!isId(requestId) || !isId(runId) || !validPayload || runId === requestId) throw new Error('INVALID');
      if (doc.replacement || doc.revision !== revision || doc.turns.at(-1)?.status === 'pending' ||
          doc.turns.some(t => [requestId, runId].some(id => id === t.requestId || id === t.runId))) throw new Error('CONFLICT');
      const turn = { requestId, runId, user, status: 'pending', ...stamp() };
      if (background) turn.background=true;
      if (files) turn.files=structuredClone(files);
      if (images) turn.images = images.map(({ name, mimeType, data }) => ({ name, mimeType, data }));
      const box = mailbox();
      if (box.queue.length) {
        const first = box.queue[0];
        if (box.paused || !!first.background!==!!background || first.requestId !== requestId || first.user !== user || !sameFiles(first.files,files)) throw Error('QUEUE_ORDER');
        box.queue.shift();
      }
      return commit([...doc.turns, turn], undefined, box, doc.revision+1,
        {starting:true, admitted:doc.mailbox?.queue.length ? undefined : requestId});
    },
    async finish(runId, revision, status, assistant, stopMode, cards, packet, ink, failure, replayIncomplete = false, upstream, retryLog) {
      if(packet && status==='completed' && bound && originals && doc.revision===revision &&
         (doc.replacement?.runId??doc.turns.at(-1)?.runId)===runId){
        const turn=doc.replacement?doc.turns[doc.replacement.index]:doc.turns.at(-1);
        await originals.save(runId,{...packet,textVersion:textVersion(turn.user,assistant)});
      }
      const box = mailbox();
      if (stopMode) {
        if (status !== 'cancelled') throw Error('INVALID_STOP');
        if (stopMode === 'retract' && !doc.replacement) {
          const last = doc.turns.at(-1);
          if (doc.revision !== revision || last?.runId !== runId || last.status !== 'pending') throw Error('CONFLICT');
          box.returned.push({ requestId:last.requestId, user:last.user, files:last.files });
        }
        box.returned.push(...box.queue.filter(e=>!e.background));
        box.queue=box.queue.filter(e=>e.background);
        box.paused = !!box.queue.length;
        if (stopMode === 'retract' && !doc.replacement) return commit(doc.turns.slice(0,-1), undefined, box);
      } else if (box.queue.length && status !== 'completed') box.paused = true;
      if (doc.replacement) {
        if (doc.revision !== revision || doc.replacement.runId !== runId) throw Error('CONFLICT');
        if (status !== 'completed') return commit(doc.turns, undefined, box);
        if (!isReplyText(assistant)) throw Error('INVALID');
        const { index } = doc.replacement;
        const old = replacementBase(doc.turns[index]);
        if (doc.replacement.assistantStamp) old.assistantStamp = doc.replacement.assistantStamp;
        if (cards) old.cards = cards;
        if (validRetries(retryLog)) old.retryLog=structuredClone(retryLog);
        return commit([...doc.turns.slice(0,index), { ...old, runId, status:'completed', assistant }], undefined, box, doc.revision+1, {completed:runId, ink});
      }
      const last = doc.turns.at(-1);
      if (doc.revision !== revision || last?.runId !== runId || last.status !== 'pending') throw new Error('CONFLICT');
      if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(status) ||
          (status === 'completed' && !isText(assistant))) throw new Error('INVALID');
      const turn = { ...last, status };
      if (replayIncomplete && stopMode === 'stop' && !cards?.length && !isReplyText(assistant)) assistant = '用户已中止消息';
      if (cards) turn.cards = cards;
      if (status!=='interrupted' && validRetries(retryLog))turn.retryLog=structuredClone(retryLog);
      if (status==='failed' && validReport(upstream) && failure==='HTTP_'+upstream.status) turn.upstream=upstream;
      if (status === 'failed' && cards?.length && toolFailureCodes.has(failure)) turn.toolFailure = failure;
      if (status === 'completed') turn.assistant = assistant;
      else if ((status === 'failed' || stopMode === 'stop') && isReplyText(assistant)) turn.partial = assistant;
      await commit([...doc.turns.slice(0, -1), turn], undefined, box, doc.revision+1,
        {completed:status === 'completed' ? runId : undefined,
         incomplete:replayIncomplete && (status === 'failed' || stoppedReply(turn)) ? runId : undefined, ink});
    },
  };
  for (const op of ['arrived','saveDraft','begin','revise','regenerate','finish','promoteInputs','updateMailbox','bindReplay','selectReplay','revokeReplay','commitCheckpoint']) history[op] = serial(history[op]);
  if (doc.replacement) await commit(doc.turns);
  const tail = doc.turns.at(-1);
  const draft = await readRecovery(tail);
  if (draft) {
    // Restore only the original grant, never confer access on a new endpoint.
    const grant = doc.replay;
    if (grant && !grant.revoked && grant.epoch === draft.epoch && grant.binding === draft.binding) recoveringRun = tail.runId;
    const ink = recoveringRun && eligibleInk({inkPackets:[draft.ink]},new Set([recoveringRun]))[0];
    await history.finish(tail.runId, doc.revision, 'cancelled', draft.text, 'stop', draft.cards, undefined, ink, undefined, !!recoveringRun);
    recoveringRun = undefined;
  } else if (tail?.status === 'pending') await history.finish(tail.runId, doc.revision, 'interrupted');
  if (doc.mailbox?.queue.length && !doc.mailbox.paused) await history.updateMailbox('pause');
  return history;
}
