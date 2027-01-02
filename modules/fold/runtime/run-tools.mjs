import {wireEstimate} from './context.mjs';
import { profileEntry } from '../native/forge-contract.mjs';
import { diaryEntry, directDiary } from '../native/diary.mjs';
import { resolveAskUserTimeoutMs } from '../native/ask-user.mjs';
import { isDeepStrictEqual } from 'node:util';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { compile } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import { modelEndpoint, profileRevocation } from './model-profile.mjs';

// Local control only, never parsed from model text or tool content.
export class ReaderStop extends Error {}

// Responses replay replaces a whole assistant + tool results group, never a lone call.
const publicReasoningKeys = new Set(['type','id','status','summary']);
export function requiresReasoningReplay(item) {
  if (item.type !== 'reasoning') return false;
  if (Object.keys(item).some(k => !publicReasoningKeys.has(k) && !(k === 'encrypted_content' && item[k] == null))) return true;
  return !Array.isArray(item.summary) || item.summary.some(part =>
    part?.type !== 'summary_text' || typeof part.text !== 'string' ||
    Object.keys(part).some(k => k !== 'type' && k !== 'text'));
}

const invalid = () => { throw new Error('INVALID_TOOL_RUN'); };
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

// Trusted host bindings only. Never hydrate executors from profile, prompt or IPC.
export function bindAbilities(abilities, profile) {
  if (!Array.isArray(abilities)) invalid();
  const catalog = new Map();
  for (const { id, version, manual, loaded = false, readers = [] } of abilities) {
    if (!identifier(id) || catalog.has(id) || typeof version !== 'string' || !version ||
        typeof manual !== 'string' || typeof loaded !== 'boolean' || !Array.isArray(readers)) invalid();
    const guide = profile.desktop && profile.evidence?.ink?.manual;
    const notes=[];
    const tools=bindReaders(readers,profile,notes);
    if (profile.desktop) {
      notes.unshift('通过 fc 调用，tool 为目录中的工具名，参数与 tool 同层。已授权即可直调，查手册不改变权限。');
      for (const tool of tools) if (!tool[pinned]) {
        const nested = needsArguments(tool);
        const route = 'fc({tool:'+JSON.stringify(tool.name)+', …})';
        const hint = nested ? '业务参数统一放在 arguments 对象内，留档标记在外层。' : '';
        notes.push(route+' '+hint+JSON.stringify(tool.parameters));
      }
    }
    const text=[manual,...notes].join('\n');
    catalog.set(id, {id,version,manual:guide ? guide(id,text) : text,...(!profile.desktop && {loaded}),tools});
  }
  return catalog;
}

// Strip schema annotations, not application fields named "description" or literal values.
function desktopSchema(schema,path,notes) {
  if (!schema || typeof schema!=='object') return schema;
  if (Array.isArray(schema)) return schema.map(s=>desktopSchema(s,path,notes));
  const out={...schema};
  if(typeof out.description==='string') {
    if(out.description) notes?.push(`${path}: ${out.description}`);
    delete out.description;
  }
  for(const [key,value] of Object.entries(out)) {
    if(!value || typeof value!=='object') continue;
    if(['properties','patternProperties','$defs','definitions','dependentSchemas'].includes(key)) {
      out[key]=Object.fromEntries(Object.entries(value).map(([k,v])=>[k,desktopSchema(v,`${path}.${k}`,notes)]));
    } else if(!['default','const','examples','enum','required','dependentRequired'].includes(key)) {
      out[key]=desktopSchema(value,path,notes);
    }
  }
  return out;
}
function bindReaders(readers, profile, notes) {
  const names = new Set(profile.desktop ? ['vability','fc'] : ['vability']);
  return Array.from(readers, reader => {
    const { name, description, parameters, read } = reader ?? {};
    if (!identifier(name) || names.has(name) || typeof description !== 'string' ||
        !parameters || typeof read !== 'function') invalid();
    const forge=reader.effect==='forge';
    if (forge && (!profile.desktop || (name!==profileEntry && !name.startsWith('forge_')))) invalid();
    if (!forge && name===profileEntry) invalid();
    const resident=reader.effect==='diary' && profile.desktop && Object.hasOwn(directDiary,name);
    const diary=resident || (reader.effect==='diary' && profile.desktop && name===diaryEntry);
    const interactive=reader.effect==='interactive' && profile.desktop && name==='ask_user';
    if (!forge && !diary && !interactive && reader.effect!==undefined && reader.effect!=='review') invalid();
    const review=reader.effect==='review';
    if (review !== (name==='demo_write')) invalid();
    names.add(name);
    const extraInk = profile.desktop && profile.evidence?.ink?.instruction && parameters.type === 'object' && parameters.properties && !Object.hasOwn(parameters.properties,'ink');
    const useManual=profile.desktop && !resident;
    const base=useManual ? desktopSchema(parameters,name,notes) : parameters;
    const schema=extraInk ? {...base,properties:{...base.properties,ink:entryParameters.properties.ink}} : base;
    return { name, review, [nestedFields]: profile.desktop && ['tool','ink'].some(k=>Object.hasOwn(parameters.properties ?? {},k)), [pinned]: resident, [piSource]: reader.pi === true && !!reader.pluginDigest, label: name, description: useManual ? '' : description, parameters: schema, check: profile.desktop ? undefined : compile(parameters, { formats }).check,
      async execute(_id, args, parent) {
        if (extraInk && Object.hasOwn(args, 'ink')) { args = {...args}; delete args.ink; }
        const timeoutMs = interactive ? resolveAskUserTimeoutMs(args) : (forge || diary ? 215000 : 30000);
        const signal = AbortSignal.any([parent, profileRevocation(profile), AbortSignal.timeout(timeoutMs)]);
        signal.throwIfAborted();
        const cancelled = Promise.withResolvers();
        const abort = () => cancelled.reject(new Error('ABORTED'));
        signal.addEventListener('abort', abort, { once: true });
        try {
          const output = await Promise.race([cancelled.promise, Promise.resolve().then(async () => {
            if (profile.checkAbility) await profile.checkAbility();
            signal.throwIfAborted();
            profile.authorize(modelEndpoint(profile));
            return review || forge || reader.pi === true ? read(args,signal,_id) : read(args,signal);
          })]);
          signal.throwIfAborted();
          if (forge && output?.isError) return output;
          // The wire verifier accepts a single text block only. Never silently discard other blocks.
          const pi = reader.pi === true;
          if (pi && (!Array.isArray(output?.content) || output.content.length !== 1 ||
              output.content[0]?.type !== 'text' || output.isError)) invalid();
          const text = pi ? output.content[0].text : output;
          if (text instanceof ReaderStop) return { content: [], details: text };
          if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65536) invalid();
          return { content: [{ type: 'text', text }], details: pi ? output.details ?? {} : {} };
        } finally {
          signal.removeEventListener('abort', abort);
        }
      },
    };
  });
}

const entryParameters = { type: 'object', properties: {
  action: { type: 'string', enum: ['list', 'get', 'load', 'unload'] }, ref: { type: 'string' },
  ink: { type: 'string', enum: ['mark_history'] },
}, required: ['action'], additionalProperties: false };
const checkEntry = compile(entryParameters).check;

const nestedFields = Symbol('reader owns a routing field');
const needsArguments = reader => reader[nestedFields] === true;
const guideParameters = { ...entryParameters, properties: { ...entryParameters.properties,
  action: {type:'string',enum:['list','get']},
} };
// Desktop tools are executable from the first hop. Only host grants supply readers.
// Wire envelopes remain intact for Pi replay; UI and evidence use the inner identity.
function desktopDispatch(catalog, entry, guard) {
  const direct = [], targets = new Map(), names = new Set(['fc','vability']);
  for (const pack of catalog.values()) for (const reader of pack.tools) {
    if (names.has(reader.name)) invalid();
    names.add(reader.name);
    if (reader[pinned]) direct.push(reader);
    else targets.set(reader.name, guard(reader));
  }
  function resolve(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args,'tool')) return;
    const {tool:name,...fields} = args;
    const reader = targets.get(name);
    if (!reader) return;
    // Readers with reserved business fields receive only the nested arguments.
    let input = fields;
    if (needsArguments(reader)) {
      const {arguments: nested, ink, ...other} = fields;
      if (!nested || typeof nested!=='object' || Array.isArray(nested) || Object.keys(other).length) return;
      input = nested;
    }
    return {reader,name,input};
  }
  const fc = { name:'fc', label:'FC', description:'按 vability 手册调用已授权工具。tool 与参数平铺，无需加载。',
    parameters:{type:'object',properties:{tool:{type:'string'},ink:entryParameters.properties.ink},required:['tool'],additionalProperties:true},
    async execute(id,args,signal) {
      const target = resolve(args);
      if (!target) throw Error('Tool not found or invalid arguments. Use vability list/get to check authorized tools.');
      const {reader,name,input} = target;
      let checked;
      try { checked = validateToolArguments(reader,{name,arguments:input}); }
      catch (err) { throw Error(String(err.message).split('\n\nReceived arguments:')[0].slice(0,1200)); }
      return reader.execute(id,checked,signal);
    },
  };
  return {tools:[...direct,entry,fc],resolve};
}
const piSource = Symbol("bound Pi reader");
const pinned = Symbol('resident native tool');
export function createToolRun(catalog, profile, runId, fold, fixedTools = false, limits, extension, compact, hints, flow) {
  if(limits && (!Number.isInteger(limits.hops)||limits.hops<1||limits.hops>32||!Number.isInteger(limits.calls)||limits.calls<1||limits.calls>64)) invalid();
  const revoked = profileRevocation(profile);
  const seen = new Set();
  const groups = [];
  let folded = 0;
  let signed = false;
  let loaded = profile.desktop ? undefined : new Set([...catalog.values()].filter(pack => pack.loaded).map(pack => pack.id));
  const projectGranted = () => (next?.loaded ?? loaded ?? catalog).has('project');
  const entry = {
    name: 'vability', label: 'VAbility',
    description: profile.desktop ? '' : 'List granted capability packs, or load/get/unload a pack by ref. Loading a pack returns its manual and activates its tools for the next turn.',
    parameters: profile.desktop ? guideParameters : entryParameters, check: checkEntry,
    async execute(_id, { action, ref }, signal) {
      if (profile.checkAbility) await profile.checkAbility();
      signal.throwIfAborted();
      profile.authorize(modelEndpoint(profile));
      const describe = ({ id, version }) => ({ ref: id, version, loaded: loaded.has(id) });
      const pack = catalog.get(ref);
      if (action !== 'list' && !pack) throw Error('Unknown capability. Use vability list to see available refs.');
      if (profile.desktop) {
        const describeGuide = ({id,version,tools}) => ({ref:id,version,tools:tools.map(t=>t.name)});
        if (action !== 'list' && action !== 'get') throw Error('Use list/get; no activation required.');
        const value = action === 'list' ? [...catalog.values()].map(describeGuide) : {...describeGuide(pack),manual:ref==='project' && extension?.projectGuide ? extension.projectGuide(pack.manual,_id) : pack.manual};
        return {content:[{type:'text',text:JSON.stringify(value)}],details:{}};
      }
      const wasLoaded = !!pack && loaded.has(ref);
      let isLoaded = wasLoaded;
      if (action === 'load' || action === 'unload') {
        const ids = new Set(next?.loaded ?? loaded);
        if (action === 'load') ids.add(ref); else ids.delete(ref);
        isLoaded = ids.has(ref);
        next = { loaded: ids, tools: snapshot(ids) };
      }
      const value = action === 'list' ? [...catalog.values()].map(describe) : action === 'get'
        ? { ...describe(pack), manual: ref === 'project' && extension?.projectGuide ? extension.projectGuide(pack.manual, _id) : pack.manual }
        : { ref, version: pack.version, loaded: isLoaded, ...(wasLoaded && action === 'load' ? { alreadyLoaded: true } : {}), next: action };
      return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
    },
  };
  // Only an accepted, standalone call can reach the review gate. Never reuse
  // a proposal after refusal, expiry or a duplicate dispatch in the same run.
  let proposal,issued=false;
  function guard(tool) {
    if (!tool.review) return tool;
    return {...tool, execute(id,args,signal) {
      const p=proposal;
      proposal=undefined;
      if (!p || p.id!==id || !isDeepStrictEqual(p.args,args)) invalid();
      return tool.execute(id,p.args,signal);
    }};
  }
  function snapshot(ids) {
    const tools = [...catalog.values()].flatMap(pack => ids.has(pack.id) ? pack.tools : pack.tools.filter(tool=>tool[pinned]));
    if ((!profile.desktop && tools.length > 16) || new Set(tools.map(tool => tool.name)).size !== tools.length) invalid();
    return fixedTools ? tools.map(guard) : [...tools.map(guard), entry];
  }
  const desktop = profile.desktop && desktopDispatch(catalog,entry,guard);
  let tools = desktop ? desktop.tools : snapshot(loaded);
  let next;
  const pending = new Map();
  let fields = {};
  function captureResponse(index,item) {
    signed ||= requiresReasoningReplay(item);
    if(item.type!=='function_call')return;
    const {call_id:id,id:itemId,name,arguments:args}=item;
    if(!identifier(id)||pending.has(index)|| (itemId!=null && (typeof itemId!=='string'||itemId.includes('|'))))invalid();
    pending.set(index,{id,name,args,itemId});
  }
  function capture(chunk) {
    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) return;
    for (const key of ['reasoning_content', 'reasoning', 'reasoning_text']) {
      if (delta[key] == null) continue;
      if (typeof delta[key] !== 'string') invalid();
      fields[key] = (fields[key] ?? '') + delta[key];
    }
    if (delta.reasoning_details != null) signed = true;
    if (typeof delta.reasoning_opaque === 'string') fields.reasoning_opaque = delta.reasoning_opaque;
    for (const part of delta.tool_calls ?? []) {
      const { index, id, type, function: fn } = part;
      if (!Number.isSafeInteger(index) || index < 0 || (!profile.desktop && index >= 16) || (type && type !== 'function')) invalid();
      const call = pending.get(index) ?? { args: '', signatures: {} };
      if (id && call.id && id !== call.id) invalid();
      if (fn?.name && call.name && fn.name !== call.name) invalid();
      if (id) call.id = id;
      if (fn?.name) call.name = fn.name;
      if (fn?.arguments != null) {
        if (typeof fn.arguments !== 'string') invalid();
        call.args += fn.arguments;
      }
      const direct = part.thought_signature;
      const nested = part.extra_content?.google?.thought_signature;
      // Distinct gateways send either spelling. Retain the exact signed field
      // at its original location; never synthesize a missing signature.
      if (profile.helium && [direct,nested].some(s=>s!=null &&
          (typeof s!=='string' || s.length>65536 || !/^[\x21-\x7e]+$/.test(s)))) invalid();
      for (const signature of [direct, nested]) {
        if (signature == null) continue;
        if (typeof signature !== 'string' || !signature || (call.signature && signature !== call.signature)) invalid();
        call.signature = signature;
      }
      if (direct != null) call.signatures.thought_signature = direct;
      if (nested != null) call.signatures.extra_content = { google: { thought_signature: nested } };
      pending.set(index, call);
    }
  }
  // Pi emits message_end before executing any tool, even on malformed stops.
  function accept(message, canContinue) {
    const blocks = message.content.filter(part => part.type === 'toolCall');
    if (!blocks.length && !pending.size && message.stopReason !== 'toolUse') {
      fields = {};
      return;
    }
    if (!blocks.length || message.rawStopReason !== (profile.responses ? 'completed' : 'tool_calls') || message.stopReason !== 'toolUse' ||
        blocks.length !== pending.size) invalid();
    if(!canContinue || seen.size+blocks.length>(limits?.calls ?? (profile.desktop ? Infinity : 16))) {
      if(limits) throw Error('TOOL_LIMIT');
      invalid();
    }
    revoked.throwIfAborted();
    const byId = new Map();
    for (const candidate of pending.values()) {
      if (!identifier(candidate.id) || byId.has(candidate.id)) invalid();
      byId.set(candidate.id, candidate);
    }
    if (byId.size !== blocks.length) invalid();
    const calls = [];
    for (const block of blocks) {
      // Keep Pi's compound output identifier out of the history and Forge keys.
      const call = byId.get(profile.responses ? block.id.split('|',1)[0] : block.id);
      if(profile.responses){
        if(!call || block.id!==call.id+'|'+call.itemId)invalid();
        block.id=call.id;
      }
      const tool = tools.find(item => item.name === block.name);
      if (!call || seen.has(call.id) || call.name !== block.name) invalid();
      byId.delete(block.id);
      // Desktop Pi owns argument validation and missing-tool results. Keep
      // the original wire bytes for signed replay, not a second parser.
      if (!profile.desktop && (!tool || block.argumentsError || !tool.check(block.arguments) ||
          !isDeepStrictEqual(JSON.parse(call.args), block.arguments))) invalid();
      const target = desktop && block.name==='fc' ? desktop.resolve(block.arguments) : undefined;
      if (target) call.hostName = target.name;
      if (tool?.review || target?.reader.review) {
        if (issued || blocks.length!==1) invalid();
        issued=true;
        proposal={id:call.id,args:Object.freeze({...(target?.input ?? block.arguments)})};
      }
      if (!profile.desktop && tool === entry) {
        const { action, ref } = block.arguments;
        if (action === 'list' ? (ref !== undefined && ref !== '') : !catalog.has(ref)) invalid();
      }
      seen.add(call.id);
      calls.push(call);
    }
    signed ||= calls.some(call => call.signature) || Object.keys(fields).length > 0;
    groups.push({ message, calls, fields, results: [], bytes: 0,
      keep: message.content.length !== blocks.length || calls.some(call => call.name === entry.name || (call.hostName ?? call.name) === 'archive_recall') });

    pending.clear();
    fields = {};
  }
  function result(message, marked) {
    const group = groups.at(-1);
    const call = group?.calls[group.results.length];
    if (!call || message.toolCallId !== call.id || message.toolName !== call.name) invalid();
    group.keep ||= message.isError || !!marked || call.name === 'demo_write';
    group.results.push(message);
    if (desktop) (group.hostResults ??= []).push(call.hostName ? {...message,toolName:call.hostName} : message);
    if (fold) group.bytes += Buffer.byteLength(message.content[0].text);
  }
  // Pi may synthesize missing results in convertToLlm. Check identity here,
  // before conversion. Only this Run can retire a closed group, synchronously.
  function project(items) {
    if (!groups.length) return items;
    let cursor = 0;
    let output;
    let start = 0;
    for (const group of groups) {
      const at = items.indexOf(group.message, cursor);
      if (at < 0 || (!group.summary && group.results.length !== group.calls.length) ||
          group.results.some((row, i) => row !== items[at + 1 + i])) invalid();
      if (compact && !group.archived) {
        revoked.throwIfAborted();
        compact.close(group,group.results.map(m=>extension?.proof?.(m.toolCallId)??{}),{
          signed,seam:extension?.hasLeaf?.(group.results.at(-1).toolCallId),
          gap:cursor>0 && at!==cursor,
        });
        group.archived=true;
      }
      cursor = at + 1 + group.results.length;
    }
    cursor=0;
    for(const group of groups){
      const at=items.indexOf(group.message,cursor);
      cursor=at+1+group.results.length;
      const replacement=compact?.replacement(group);
      if(replacement!==undefined){
        output??=[];
        for(let i=start;i<at;i++)output.push(items[i]);
        if(replacement!==null)output.push({role:'assistant',content:[{type:'text',text:replacement}],stopReason:'stop',timestamp:group.message.timestamp});
        start=cursor;
        continue;
      }
      if (group.summary) {
        // A changed or deleted source must not resurrect either projection.
        const current = fold.resolve({ runId, callIds: group.ids });
        if (current?.summary !== group.summary.content[0].text || current.version !== group.version ||
            (group.settled && current.settled !== true)) invalid();
      } else if (fold && !signed && !group.keep && group !== groups.at(-1)) {
        revoked.throwIfAborted();
        const callIds = Object.freeze(group.calls.map(call => call.id));
        const evidence = fold.resolve({ runId, callIds });
        const text = evidence?.summary;
        if ((evidence?.settled === true || group.bytes >= fold.thresholdBytes) &&
            typeof text === 'string' && text.trim() && Buffer.byteLength(JSON.stringify(text)) < group.bytes) {
          revoked.throwIfAborted();
          group.summary = { ...group.message, content: [{ type: 'text', text }], stopReason: 'stop', rawStopReason: 'stop' };
          group.ids = callIds;
          group.version = evidence.version;
          group.settled = evidence.settled === true;
          group.calls = undefined;
          group.fields = undefined;
          folded++;
        }
      }
      if (group.summary) {
        output ??= [];
        for (let i = start; i < at; i++) output.push(items[i]);
        output.push(group.summary);
        start = cursor;
      }
    }
    return output ? output.concat(items.slice(start)) : items;
  }
  function restore(payload) {
    const active = groups.filter(group => !group.summary && compact?.replacement(group)===undefined);
    let index = 0;
    if(profile.responses){
      const expected=active.flatMap(group=>group.calls.map((call,j)=>({call,result:group.results[j]})));
      let received=0;
      for(const item of payload.input){
        if(item.type==='function_call'){
          const call=expected[index++]?.call;
          if(!call||item.call_id!==call.id||item.name!==call.name)invalid();
          item.arguments=call.args;
          if(call.itemId?.startsWith('fc_'))item.id=call.itemId;
        } else if(item.type==='function_call_output'){
          const entry=expected[received++];
          if(!entry||received>index||item.call_id!==entry.call.id)invalid();
          const text=entry.result.content[0].text.toWellFormed();
          if(item.output!==(text.trim()?text:'(no tool output)'))invalid();
          item.output=text;
        }
      }
      if(index!==expected.length||received!==index)invalid();
      return;
    }
    const rows = payload.messages;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row.role === 'tool') invalid();
      if (!row.tool_calls) continue;
      const group = active[index++];
      if (row.role !== 'assistant' || !group || row.tool_calls.length !== group.calls.length) invalid();
      Object.assign(row, group.fields);
      for (const [j, tool] of row.tool_calls.entries()) {
        const call = group.calls[j];
        const receipt = rows[++i];
        if (tool.id !== call.id || tool.function.name !== call.name || receipt?.role !== 'tool' ||
            receipt.tool_call_id !== call.id || receipt.content !== group.results[j].content[0].text.toWellFormed()) invalid();
        Object.assign(tool, call.signatures);
        tool.function.arguments = call.args;
      }
    }
    if (index !== active.length) invalid();
  }
  return { desktop:profile.desktop, get tools() { return tools; }, isPiReader: name => tools.some(t => t.name === name && t[piSource]), capture, captureResponse, accept, result, project, restore,
    display(name,args) {
      if (desktop && !tools.some(t=>t.name===name)) return;
      if (!desktop || name!=='fc') return {name,arguments:args,pi:tools.some(t=>t.name===name && t[piSource])};
      const target=desktop.resolve(args);
      if(target) return {name:target.name,arguments:target.input,pi:target.reader[piSource]};
    },
    hostName(message) {
      const group=groups.at(-1);
      const call=group?.calls[group.results.length];
      if (!call || message.toolCallId!==call.id || message.toolName!==call.name) invalid();
      return call.hostName ?? call.name;
    },
    observeBudget:compact?.observe, flowWire:flow?.wire,
    projectLeaves:(extension || hints || flow) && ((body,limit,cuts)=>{
      if (extension) body=extension.project(body,limit,cuts,compact?.anchor,projectGranted());
      if (hints) body=hints.project(body,limit,cuts,wireEstimate);
      return flow?.project(body,limit,cuts) ?? body;
    }),
    afterBatch:(extension || compact || hints || flow) && (async(items,signal)=>{
      const group=groups.at(-1);
      if(!group)return;
      if(!group.calls || group.calls.length!==group.results.length)invalid();
      hints?.batch(group);
      flow?.batch(group,extension?.proof);
      if(extension)await extension.afterBatch(group.hostResults ?? group.results,projectGranted());
      if(compact && !group.archived){
        revoked.throwIfAborted();
        let gap=false;
        if(Array.isArray(items) && groups.length>=2){
          const prev=groups.at(-2);
          const prevAt=items.indexOf(prev.message);
          const curAt=prevAt>=0 ? items.indexOf(group.message, prevAt+1+prev.results.length) : -1;
          gap=prevAt>=0 && curAt>=0 && curAt!==prevAt+1+prev.results.length;
        }
        await compact.closeAsync(group,group.results.map(m=>extension?.proof?.(m.toolCallId)??{}),{
          signed,seam:extension?.hasLeaf?.(group.results.at(-1).toolCallId),gap,
        },signal);
        group.archived=true;
      }
    }),
    observe(message) {
      const group = groups.at(-1);
      const call = group?.calls[group.results.length];
      if (!call || message.toolCallId !== call.id || message.toolName !== call.name) invalid();
      const name=call.hostName ?? call.name;
      if (!fold?.observe || (extension && (name===profileEntry || name.startsWith('forge_')))) {
        if (!profile.desktop) return;
        const block = group.message?.content?.find(part => part.type === 'toolCall' && part.id === call.id);
        if (block?.arguments && typeof block.arguments === 'object' && block.arguments.ink === 'mark_history') {
          return { ink: 'mark_history' };
        }
        try {
          const parsed = JSON.parse(call.args);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.ink === 'mark_history') {
            return { ink: 'mark_history' };
          }
        } catch { /* non-object args */ }
        return;
      }
      return fold.observe(call,message.content[0].text);
    },
    verifyEvidence: fold?.check, verifyService:fold?.verify, hopLimit:limits?.hops, callLimit:limits?.calls,
    get foldedGroups() { return compact ? compact.folded : fold ? folded : undefined; },
    get revokedDuringBatch() { return seen.size > 0 && revoked.aborted; },
    prepare(context, wrapUp = false) {
      if (wrapUp && profile.desktop) {
        return {
          context: {
            ...context,
            tools: [],
            messages: [
              ...context.messages,
              { role: 'user', content: '[系统收尾提醒] 本轮连续工具调用已达安全步数上限，请勿再发起工具调用，立即基于已获工具回执向用户输出完整清晰的正文总结。', timestamp: Date.now() },
            ],
          },
        };
      }
      if (!next) return;
      ({ loaded, tools } = next);
      next = undefined;
      return { context: { ...context, tools } };
    },
    clear() { groups.length = 0; seen.clear(); pending.clear(); fields = {}; },
  };
}
