import {isExperienceTool,validExperienceCard} from './experience-tools.mjs';
import {isDesktopTool,validDesktopToolCard,summarizeDesktopToolReceipt} from '../native/desktop-tools.mjs';
import {summarizeAskUserKey} from '../native/ask-user.mjs';
// Shared bounded identifiers for service grants and durable display metadata.
export const serviceFile=s=>typeof s==='string' && /^[a-zA-Z0-9_-]{1,40}\.txt$/.test(s);
export const serviceTerm=s=>typeof s==='string' && /^[a-z]{1,24}$/.test(s);
export const serviceProject=s=>typeof s==='string' && /^[a-zA-Z0-9_-]{1,40}$/.test(s);
import {profileTools,profileEntry,profileName} from '../native/forge-contract.mjs';
import {diaryNames,diaryEntry,retiredDiary} from '../native/diary.mjs';
const isDiary = name=>Object.hasOwn(diaryNames,name) || retiredDiary.includes(name);
const DIARY_WRITE_FIELDS = Object.freeze({
  diary_create: new Set(['maid','folder','Date','fileName','Content','Tag','preserveFileUrls']),
  diary_update: new Set(['maid','folder','fileName','target','replace']),
});
const isDiaryWrite = name => Object.hasOwn(DIARY_WRITE_FIELDS, name);
const DIARY_ARGS_MAX = 65536;
function cleanDiaryArgs(name, value) {
  if (!isDiaryWrite(name) || !value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const allowed = DIARY_WRITE_FIELDS[name], out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'ink') continue;
    if (!allowed.has(k)) continue;
    if (k === 'preserveFileUrls' && typeof v === 'boolean') out[k] = v;
    else if (k !== 'preserveFileUrls' && typeof v === 'string') out[k] = v;
    else return undefined;
  }
  const json = JSON.stringify(out);
  return json.isWellFormed() && json.length <= DIARY_ARGS_MAX ? json : undefined;
}
function validDiaryArgs(name, raw) {
  if (!isDiaryWrite(name) || typeof raw !== 'string' || !raw.isWellFormed() || raw.length > DIARY_ARGS_MAX) return false;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    return cleanDiaryArgs(name, obj) === raw;
  } catch { return false; }
}
const cleanMetaText = v => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s && s.length <= 260 && s.isWellFormed() && !/[^\P{Cc}]/u.test(s) && ![...s].some(ch => { const n = ch.codePointAt(0); return n < 32 || (n >= 127 && n <= 159); }) ? s : undefined;
};
// Receipt text itself is never stored. Extract only confirmed folder/fileName
// fields; any unparsable or legacy text simply yields undefined.
function diaryReceiptMeta(receipt) {
  if (typeof receipt !== 'string' || !/^[a-z_]+ success\r?\n/.test(receipt)) return undefined;
  const body = receipt.replace(/^[a-z_]+ success\r?\n/, '');
  const meta = {};
  try {
    const obj = JSON.parse(body);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const fileName = cleanMetaText(obj.fileName), folder = cleanMetaText(obj.folder);
      if (fileName) meta.fileName = fileName;
      if (folder) meta.folder = folder;
    }
  } catch { /* Non-JSON receipt: fall back to quoted filename scan. */ }
  if (!meta.fileName) {
    const m = body.slice(0, 2000).match(/([A-Za-z0-9_\u3000-\u9fff.()-]{1,200}\.(?:txt|md))(?=["'\s，,。)]|$)/i);
    const fileName = m ? cleanMetaText(m[1]) : undefined;
    if (fileName) meta.fileName = fileName;
  }
  return meta.fileName || meta.folder ? meta : undefined;
}
function validDiaryMeta(value) {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.some(k => k !== 'fileName' && k !== 'folder') || !keys.length) return false;
  return (!('fileName' in value) || cleanMetaText(value.fileName) === value.fileName) &&
    (!('folder' in value) || cleanMetaText(value.folder) === value.folder);
}
const keys = new Map([
  ...Object.keys(diaryNames).map(name=>[name,new Set(['diary'])]),
  ...Object.keys(profileTools).map(name=>[name,new Set(['project'])]),
  ['archive_recall',new Set(['blocks','search','read','user_messages'])],
  ['fold_sample',new Set(['blue','amber','missing','slow'])],
  ['vability',new Set(['list',...['get','load','unload'].flatMap(a=>['project','memory','proposal','desktop-native','archive','diary'].map(ref=>a+':'+ref))])],
  ['projectforge',new Set(['north.txt','south.txt'])],
  ['rag_lookup',new Set(['tide','wind'])],
  ['demo_write',new Set(['north.txt:blue','north.txt:amber','south.txt:blue','south.txt:amber'])],
]);
// Read-only retired Forge names kept solely so pre-migration history files remain readable.
// Never add them back into profileTools or beginCard().
const legacyProfileTools = new Set(['forge_action']);
const isProfileCard = name => Object.hasOwn(profileTools, name) || legacyProfileTools.has(name);
const historyKeys = new Map([
  ...keys,
  ...retiredDiary.map(name=>[name,new Set(['diary'])]),
  ...[...legacyProfileTools].map(name => [name, new Set(['project'])]),
]);
function cleanDisplayValue(v) {
  if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return v;
  if (typeof v !== 'string') return undefined;
  const one = v.replace(/\s+/g, ' ').trim();
  if (!one) return undefined;
  return (one.length > 64 ? one.slice(0, 61) + '...' : one).toWellFormed();
}
const FORGE_ARG_KEYS = ['command','workspace','workspaceAlias','projectId','name','dir','directory','path','from','to','ticketId','pick','target','doing','done','pending','blocked','remove','seq','title','scope','todo','reason','workdir','symbol','query','search','status','limit','commit','batch','toNode','capsuleId','slot','draftRevision','alias','topicId'];
const FORGE_PARAM_KEYS = ['workspace','projectId','name','dir','path','from','to','query','search','limit','batch','toNode','after','before','alias','status'];
function summarizeForgeArgs(name, a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return undefined;
  const out = {};
  for (const k of FORGE_ARG_KEYS) {
    const val = cleanDisplayValue(a[k]);
    if (val !== undefined) out[k] = val;
  }
  if (a.params && typeof a.params === 'object' && !Array.isArray(a.params)) {
    for (const k of FORGE_PARAM_KEYS) {
      if (Object.hasOwn(out, k)) continue;
      const val = cleanDisplayValue(a.params[k]);
      if (val !== undefined) out[k] = val;
    }
  }
  if (name === 'forge_query' && typeof a.code === 'string') {
    const line = a.code.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (line) out.code = cleanDisplayValue(line);
  }
  if (name === 'forge_bash' && typeof a.script === 'string') {
    const line = a.script.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (line) out.script = cleanDisplayValue(line);
  }
  if (name === 'forge_update_todos' && typeof a.add === 'string') {
    const val = cleanDisplayValue(a.add);
    if (val !== undefined) out.add = val;
  }
  const keys = Object.keys(out);
  if (!keys.length) return undefined;
  let json = JSON.stringify(out);
  while (json.length > 360 && keys.length > 1) {
    delete out[keys.pop()];
    json = JSON.stringify(out);
  }
  if (json.length > 360) {
    const k = keys[0];
    if (typeof out[k] === 'string') out[k] = out[k].slice(0, 120) + '...';
    json = JSON.stringify(out);
  }
  return json.length <= 360 ? json : undefined;
}
function validDisplayArgs(raw) {
  if (typeof raw !== 'string' || !raw.isWellFormed() || raw.length > 360) return false;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    return Object.values(obj).every(v => typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.isWellFormed() && v.length <= 128));
  } catch { return false; }
}
// Desktop Forge only: snapshot user-visible FC arguments before dispatch mutates them.
// Never serialize the tool message itself (signatures, authorization or internal details).
const privateField = /^(?:password|passwd|secret|api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|authorization|cookie|private[_-]?key)$/i;
const maskText = s => s.replace(/\b(Bearer\s+)[\w.~+\/-]+=*/gi,'$1[已隐藏]')
  .replace(/(\b(?:password|passwd|secret|api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|cookie)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}]+)/gi,'$1[已隐藏]');
function forgeInput(args) {
  return JSON.stringify(args,(k,v)=>privateField.test(k) ? '[已隐藏]' : typeof v==='string' ? maskText(v) : v);
}
function validForgeDetail(c) {
  if (typeof c.args!=='string' || !c.args.isWellFormed() ||
      !(c.receipt===null || (typeof c.receipt==='string' && c.receipt.isWellFormed()))) return false;
  try {
    const obj=JSON.parse(c.args);
    return !!obj && typeof obj==='object' && !Array.isArray(obj);
  } catch { return false; }
}
export function cardArguments({name,key,service,args,receipt}) {
  if (isExperienceTool(name) || isDesktopTool(name)) return JSON.parse(key);
  if (isProfileCard(name)) {
    if (receipt!==undefined ? validForgeDetail({args,receipt}) : validDisplayArgs(args)) return JSON.parse(args);
    return {};
  }
  if (isDiary(name)) return isDiaryWrite(name) && validDiaryArgs(name, args) ? JSON.parse(args) : {};
  if (name==='archive_recall') return {action:key};
  if (name==='vability') {
    const [action,ref]=key.split(':');
    return ref ? {action,ref} : {action};
  }
  if (name==='projectforge') return {command:'ReadCode',projectId:service?.projectId??'demo',path:key};
  if (name==='rag_lookup') return {query:key};
  if (name==='demo_write') {
    const [path,value]=key.split(':');
    return {projectId:service?.projectId??'demo',path,value};
  }
  return {key};
}
const outcomes=new Set(['simulated','denied','expired']);
const states = new Set(['ok','failed','cancelled']);
const code = /^[a-zA-Z0-9_-]{1,64}$/;
// Service receipts store only the approved display identity, never the raw result.
// Keep public text intact. Reasoning/signatures and tool payloads are not prose.
const placeholder='正在处理本批工具';
const unsafe=/<\/?(?:think(?:ing)?|analysis|script)\b|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/i;
const progressText=s=>typeof s==='string' && s.isWellFormed() && !!s.trim() && !unsafe.test(s);
export const cardProgress = c => c.service?.progress ?? c.progress;
const labelFor = text => progressText(text) ? text : placeholder;
export function replayProse(turn) {
  if (!turn.cards?.length) return turn;
  const {cards,...prose}=turn;
  if (turn.status !== 'completed' && turn.status !== 'cancelled') return prose;
  // Transient offsets into public prose, never card arguments or tool output.
  const offsets = new Map();
  let prefix = '';
  for (const card of cards) {
    const progress = cardProgress(card);
    if (progress && progress !== placeholder) prefix += progress;
    if (card.state === 'ok' && card.id) offsets.set(card.id, offsets.has(card.id) ? null : prefix.length);
  }
  prose.assistant = prefix + (turn.status === 'cancelled' ? turn.partial ?? '' : turn.assistant);
  prose.inkOffsets = offsets;
  return prose;
}
function validService(c) {
  const s=c.service;
  if(!s || typeof s!=='object' || Array.isArray(s) || typeof c.key!=='string' ||
     Object.keys(s).some(k=>!['projectId','progress'].includes(k)) ||
     (Object.hasOwn(s,'progress')&&!progressText(s.progress))) return false;
  if(c.name==='vability'||c.name==='rag_lookup') return !Object.hasOwn(s,'projectId') &&
    (c.name==='vability'?keys.get(c.name).has(c.key):serviceTerm(c.key));
  if(!serviceProject(s.projectId)) return false;
  return (c.name==='projectforge' && serviceFile(c.key)) ||
    (c.name==='demo_write' && /^[a-zA-Z0-9_-]{1,40}\.txt:(blue|amber)$/.test(c.key));
}
// Pi display metadata is never an execution grant. Do not persist arbitrary arguments or receipts.
const piName = name => typeof name==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(name) &&
  !keys.has(name) && !legacyProfileTools.has(name) && !isExperienceTool(name) && !isDesktopTool(name);
export function validCards(cards) {
  const ids = new Set();
  return Array.isArray(cards) && cards.length > 0 && (!cards[0]?.service || cards.length<=64) && cards.every(c => {
    if (c?.pi === true) {
      if (!piName(c.name) || cards[0]?.service || typeof c.id!=='string' || !code.test(c.id) || ids.has(c.id) ||
          !states.has(c.state) || c.key!=='{}' || (Object.hasOwn(c,'progress')&&!progressText(c.progress)) || Object.keys(c).sort().join(',')!==(Object.hasOwn(c,'progress')?'id,key,name,pi,progress,state':'id,key,name,pi,state')) return false;
      ids.add(c.id);
      return true;
    }
    if (isExperienceTool(c?.name) || isDesktopTool(c?.name)) {
      if (!states.has(c.state) || typeof c.id!=='string' || !code.test(c.id) || ids.has(c.id) ||
          cards[0]?.service ||
          (Object.hasOwn(c,'progress') && !progressText(c.progress)) ||
          Object.keys(c).length!==(c.state==='ok'?5:4)+Number(Object.hasOwn(c,'progress')) ||
          !(isExperienceTool(c.name) ? validExperienceCard(c) : validDesktopToolCard(c))) return false;
      ids.add(c.id);
      return true;
    }
    const scoped=!!c && Object.hasOwn(c,'service');
    if(scoped!==!!cards[0]?.service) return false;
    const hasValue = c && Object.hasOwn(c, 'value');
    const hasProgress = !!c && !scoped && Object.hasOwn(c, 'progress');
    const hasArgs = !!c && !scoped && Object.hasOwn(c, 'args');
    const allowsProgress = c && (isProfileCard(c.name) || isDiary(c.name) || c.name === 'archive_recall' || c.name === 'vability');
    const diaryWrite = c && isDiaryWrite(c.name);
    const allowsArgs = c && (isProfileCard(c.name) || diaryWrite);
    const hasDiaryMeta = c && Object.hasOwn(c, 'diary');
    const detailed = !!c && Object.hasOwn(c,'receipt');
    const reviewed=c?.name==='demo_write' && c.state==='ok';
    if (!c || (reviewed ? !outcomes.has(c.outcome) : Object.hasOwn(c,'outcome')) ||
        (hasProgress && (!allowsProgress || !progressText(c.progress))) ||
        (hasDiaryMeta && (!diaryWrite || c.state !== 'ok' || !validDiaryMeta(c.diary))) ||
        (detailed ? !hasArgs || !allowsArgs || !validForgeDetail(c) : hasArgs && (!allowsArgs || (diaryWrite ? !validDiaryArgs(c.name, c.args) : !validDisplayArgs(c.args)))) ||
        Object.keys(c).length !== (hasValue || reviewed ? 5 : 4)+Number(scoped)+Number(hasProgress)+Number(hasArgs)+Number(detailed)+Number(hasDiaryMeta) || (scoped?!validService(c):!historyKeys.get(c.name)?.has(c.key)) ||
        (hasValue && !['fold_sample','projectforge'].includes(c.name)) ||
        (hasValue && (c.state !== 'ok' || !Number.isInteger(c.value) || c.value < 0 || c.value > 99)) ||
        typeof c.id !== 'string' || !code.test(c.id) || ids.has(c.id) || !states.has(c.state)) return false;
    ids.add(c.id);
    return true;
  });
}

// Pi emits tool_execution_start before argument validation. An unrenderable
// request must not prevent Pi from returning its validation result.
export function beginCard(run, call) {
  let {name,arguments:a}=call;
  if (!a || typeof a !== 'object') return;
  // Project only the display copy. Pi's signed transcript keeps its original envelope.
  if (name===diaryEntry && call.desktop && !call.pi && !Array.isArray(a)) {
    const {command,...fields}=a;
    if(typeof command!=='string' || !Object.hasOwn(diaryNames,'diary_'+command)) return;
    name='diary_'+command;
    a=fields;
  }
  if (name===profileEntry && call.desktop && !call.pi && !Array.isArray(a)) {
    const {command,...fields}=a;
    name=profileName(command);
    if (!name) return;
    a=fields;
  }
  if (call.pi === true && piName(name)) {
    const card={id:call.id,name,key:'{}',state:'cancelled',pi:true};
    if(call.helium && run.text?.trim()) card.progress=labelFor(run.text);
    if (!validCards([card]) || run.openCard) throw Error('INVALID_TOOL_RUN');
    run.openCard=card;
    return;
  }
  if (!keys.has(name) && !isExperienceTool(name) && !isDesktopTool(name)) return;
  const cleanArgs = (a && typeof a === 'object' && !Array.isArray(a) && Object.hasOwn(a, 'ink'))
    ? Object.fromEntries(Object.entries(a).filter(([k]) => k !== 'ink'))
    : a;
  const key=isDiary(name) ? 'diary' : Object.hasOwn(profileTools,name) ? 'project' : name==='archive_recall' ? cleanArgs.action :
    name==='ask_user' ? summarizeAskUserKey(cleanArgs) :
    (isExperienceTool(name) || isDesktopTool(name)) ? JSON.stringify(cleanArgs) : name==='vability' ? (cleanArgs.ref ? cleanArgs.action+':'+cleanArgs.ref : cleanArgs.action) :
    name==='demo_write' ? cleanArgs.path+':'+cleanArgs.value : name==='projectforge' ? cleanArgs.path : name==='rag_lookup' ? cleanArgs.query : cleanArgs.key;
  const card = { id:call.id, name, key, state:'cancelled' };
  if (Object.hasOwn(profileTools,name) && call.desktop && !call.pi && !Array.isArray(a)) {
    card.args=forgeInput(a);
    card.receipt=null;
  } else if (Object.hasOwn(profileTools, name)) {
    const summary = summarizeForgeArgs(name, a);
    if (summary) card.args = summary;
  } else if (isDiaryWrite(name) && call.desktop === true && call.pi !== true) {
    const clean = cleanDiaryArgs(name, a);
    if (clean !== undefined) card.args = clean;
  }
  if(call.serviceLimit) {
    card.service={};
    if(name==='projectforge'||name==='demo_write') card.service.projectId=a.projectId;
    if(run.text?.trim()) card.service.progress=labelFor(run.text.trim());
  } else if(call.helium && (isDiary(name) || isExperienceTool(name) || isDesktopTool(name) || Object.hasOwn(profileTools,name) || name==='archive_recall' || name==='vability') && run.text?.trim()) {
    card.progress=labelFor(run.text);
  }
  if (!validCards([card])) return;
  if (run.openCard || (call.serviceLimit !== undefined && (run.cards?.length ?? 0) >= call.serviceLimit)) throw Error('INVALID_TOOL_RUN');
  run.openCard = card;
}
export function endCard(run, id, state, receipt) {
  const card = run.openCard;
  if (!card) return false;
  if (card.id !== id || !states.has(state)) throw Error('INVALID_TOOL_RUN');
  if (state==='ok' && card.name==='demo_write') {
    const {outcome}=JSON.parse(receipt);
    if (!outcomes.has(outcome)) throw Error('INVALID_TOOL_RUN');
    card.outcome=outcome;
  }
  if (state==='ok' && card.name==='projectforge') {
    const {path,value}=JSON.parse(receipt);
    if (path!==card.key || !Number.isInteger(value) || value<0 || value>99) throw Error('INVALID_TOOL_RUN');
    card.value=value;
  }
  if (state === 'ok' && card.name==='fold_sample') {
    const match = /^S6_(BLUE|AMBER|SLOW)_([0-9]{2})$/.exec(receipt);
    if (!match || match[1].toLowerCase() !== card.key) throw Error('INVALID_TOOL_RUN');
    card.value = Number(match[2]);
  }
  if (state==='ok' && isExperienceTool(card.name)) {
    card.value=JSON.parse(receipt).result;
    if(!validExperienceCard({...card,state})) throw Error('INVALID_TOOL_RUN');
  } else if (state==='ok' && isDesktopTool(card.name)) {
    card.value=summarizeDesktopToolReceipt(card.name, receipt);
    if(!validDesktopToolCard({...card,state})) throw Error('INVALID_TOOL_RUN');
  } else if (state==='ok' && isDiaryWrite(card.name)) {
    const meta = diaryReceiptMeta(receipt);
    if (meta) card.diary = meta;
  }
  // The null receipt slot distinguishes full Forge input from legacy summaries.
  // Result text belongs exclusively to sealed Ink packets.
  // Consume the preamble once, even if the model issued several calls together.
  if(card.service || card.progress) { run.text=''; delete run.prefix; }
  (run.cards ??= []).push({ ...card, state });
  delete run.openCard;
  return true;
}
