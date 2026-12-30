import {isExperienceTool,validExperienceCard} from './experience-tools.mjs';
import {isDesktopTool,validDesktopToolCard,summarizeDesktopToolReceipt} from '../native/desktop-tools.mjs';
// Shared bounded identifiers for service grants and durable display metadata.
export const serviceFile=s=>typeof s==='string' && /^[a-zA-Z0-9_-]{1,40}\.txt$/.test(s);
export const serviceTerm=s=>typeof s==='string' && /^[a-z]{1,24}$/.test(s);
export const serviceProject=s=>typeof s==='string' && /^[a-zA-Z0-9_-]{1,40}$/.test(s);
const keys = new Map([
  ['fold_sample',new Set(['blue','amber','missing','slow'])],
  ['vability',new Set(['list',...['get','load','unload'].flatMap(a=>['project','memory','proposal'].map(ref=>a+':'+ref))])],
  ['projectforge',new Set(['north.txt','south.txt'])],
  ['rag_lookup',new Set(['tide','wind'])],
  ['demo_write',new Set(['north.txt:blue','north.txt:amber','south.txt:blue','south.txt:amber'])],
]);
export function cardArguments({name,key,service}) {
  if (isExperienceTool(name) || isDesktopTool(name)) return JSON.parse(key);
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
const progressText=s=>typeof s==='string' && /^[\p{L}\p{N} ，。！？、：.,:!?()（）-]{1,240}$/u.test(s) && !!s.trim();
// Display-only. Never put progress into t.assistant or the next prompt.
export const cardProgress = c => c.service?.progress ?? c.progress;
const labelFor = text => progressText(text) ? text : '正在处理本批工具';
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
  !keys.has(name) && !isExperienceTool(name) && !isDesktopTool(name);
export function validCards(cards) {
  const ids = new Set();
  return Array.isArray(cards) && cards.length > 0 && cards.length <= (cards[0]?.service?64:16) && cards.every(c => {
    if (c?.pi === true) {
      if (!piName(c.name) || cards[0]?.service || cards.length>16 || typeof c.id!=='string' || !code.test(c.id) || ids.has(c.id) ||
          !states.has(c.state) || c.key!=='{}' || Object.keys(c).sort().join(',')!=='id,key,name,pi,state') return false;
      ids.add(c.id);
      return true;
    }
    if (isExperienceTool(c?.name) || isDesktopTool(c?.name)) {
      if (!states.has(c.state) || typeof c.id!=='string' || !code.test(c.id) || ids.has(c.id) ||
          cards.length>16 || cards[0]?.service ||
          (Object.hasOwn(c,'progress') && !progressText(c.progress)) ||
          Object.keys(c).length!==(c.state==='ok'?5:4)+Number(Object.hasOwn(c,'progress')) ||
          !(isExperienceTool(c.name) ? validExperienceCard(c) : validDesktopToolCard(c))) return false;
      ids.add(c.id);
      return true;
    }
    const scoped=!!c && Object.hasOwn(c,'service');
    if(scoped!==!!cards[0]?.service) return false;
    const hasValue = c && Object.hasOwn(c, 'value');
    const reviewed=c?.name==='demo_write' && c.state==='ok';
    if (!c || (reviewed ? !outcomes.has(c.outcome) : Object.hasOwn(c,'outcome')) ||
        Object.keys(c).length !== (hasValue || reviewed ? 5 : 4)+Number(scoped) || (scoped?!validService(c):!keys.get(c.name)?.has(c.key)) ||
        (hasValue && !['fold_sample','projectforge'].includes(c.name)) ||
        (hasValue && (c.state !== 'ok' || !Number.isInteger(c.value) || c.value < 0 || c.value > 99)) ||
        typeof c.id !== 'string' || !code.test(c.id) || ids.has(c.id) || !states.has(c.state)) return false;
    ids.add(c.id);
    return true;
  });
}

// Only use a receipt after Pi checked the entire call batch. No raw results or exceptions.
export function beginCard(run, call) {
  const {name,arguments:a}=call;
  if (call.pi === true && piName(name)) {
    const card={id:call.id,name,key:'{}',state:'cancelled',pi:true};
    if (!validCards([card]) || run.openCard || (run.cards?.length??0)>=16) throw Error('INVALID_TOOL_RUN');
    run.openCard=card;
    return;
  }
  if (!keys.has(name) && !isExperienceTool(name) && !isDesktopTool(name)) return;
  const key=(isExperienceTool(name) || isDesktopTool(name)) ? JSON.stringify(a) : name==='vability' ? (a.ref ? a.action+':'+a.ref : a.action) :
    name==='demo_write' ? a.path+':'+a.value : name==='projectforge' ? a.path : name==='rag_lookup' ? a.query : a.key;
  const card = { id:call.id, name, key, state:'cancelled' };
  if(call.serviceLimit) {
    card.service={};
    if(name==='projectforge'||name==='demo_write') card.service.projectId=a.projectId;
    if(run.text?.trim()) card.service.progress=labelFor(run.text.trim());
  } else if(call.helium && (isExperienceTool(name) || isDesktopTool(name)) && run.text?.trim()) {
    card.progress=labelFor(run.text.trim());
  }
  if (!validCards([card]) || run.openCard || (run.cards?.length ?? 0) >= (call.serviceLimit??16)) throw Error('INVALID_TOOL_RUN');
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
  }
  // Consume the preamble once, even if the model issued several calls together.
  if(card.service || card.progress) run.text='';
  (run.cards ??= []).push({ ...card, state });
  delete run.openCard;
  return true;
}
