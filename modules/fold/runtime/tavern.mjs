// Host-owned resources only. Never resolve strings from tool text or model output.
const chapters = new Map([
  ['ability:project/unknown', '未确认执行结果。先只读核对当前状态，避免重复写入。'],
  ['ability:project/denied', '请求被拒绝。停止该操作并说明所需授权，不要改用其他工具绕过。'],
  ['ability:project/failed', '先核对能力手册和参数，确认失败原因后再决定下一步。'],
]);
export function projectGuide(manual) {
  return [manual, ...Array.from(chapters, ([ref,text]) => `[${ref}] ${text}`)].join('\n');
}
export function createTavern({ enabled=false, granted, observe }={}) {
  let active = [];
  const manuals = new Map();
  const delivered = new Set();
  function emit(type, ref) {
    if (!observe) return;
    const meta = Object.freeze({type, ref});
    queueMicrotask(async () => { try { await observe(meta); } catch {} });
  }
  function resolve(ref) {
    if (!enabled || !chapters.has(ref) || !granted?.('project')) return;
    return Object.freeze({ref, text:chapters.get(ref)});
  }
  return {
    resolve,
    manual(base, callId) {
      const text = projectGuide(base);
      manuals.set(callId, text);
      return text;
    },
    afterBatch(states, visible = new Set()) {
      active = [];
      if (!enabled) return;
      const seen = new Set(visible);
      for (const state of states) {
        if (typeof state !== 'string') continue;
        const fragment = resolve('ability:project/'+state);
        if (!fragment) continue;
        if (delivered.has(fragment.ref) || seen.has(fragment.ref)) { emit('duplicate',fragment.ref); continue; }
        seen.add(fragment.ref);
        active.push(fragment.ref);
        emit('selected',fragment.ref);
      }
    },
    project(body,limit,cuts,estimate) {
      const selected=active;
      active=[];
      if (!selected.length) return body;
      const data=JSON.parse(body);
      const rows=data.input ?? data.messages;
      const receipt=row=>data.input ? row?.type==='function_call_output' : row?.role==='tool';
      if (!Array.isArray(rows) || !receipt(rows.findLast(m=>m.role!=='user'))) return body;
      // Match only host-issued VAbility receipts still present after folding.
      const visible = manuals.size && rows.some(row => {
        const id=row.call_id ?? row.tool_call_id;
        if (!receipt(row) || !manuals.has(id)) return false;
        try { return JSON.parse(data.input ? row.output : row.content)?.manual === manuals.get(id); }
        catch { return false; }
      });
      for(const ref of selected){
        if (visible) { emit('duplicate', ref); continue; }
        const fragment=resolve(ref);
        if(!fragment)continue;
        const content='[VAbility · '+ref+' · 本次参考]\n'+fragment.text;
        const candidate=appendHint(body,content);
        if (!candidate) continue;
        if(estimate(candidate)<=limit){body=candidate;delivered.add(ref);emit('projected',ref);}
        else {cuts.push({source:'optional',reason:'CONTEXT_LIMIT',bytes:Buffer.byteLength(content)});emit('budget',ref);}
      }
      return body;
    },
    fragments() { return active.map(resolve).filter(Boolean); },
    emit,
  };
}

// Request-local facts only. Never interpolate arbitrary plan, tool or user text here.
export function activityHints({enabled=false,diary=false,now=Date.now}={}) {
 let quietSince=now(), worked=false, diaryDue=false, reminded=false, recorded=false;
 function batch(group){
   if(!enabled)return;
   if(group.message?.content?.some(x=>x.type==='text'&&x.text?.trim())){quietSince=now();worked=false}
   for(const [i,call] of (group.calls??[]).entries()){
     const name=call.hostName??call.name;
     const row=group.results?.[i];if(!row||row.isError)continue;
     if(name==='diary_create'||name==='diary_update')recorded=true;
     if(name!=='project_forge')continue;
     worked=true;
     try {if(JSON.parse(call.args).command==='SubmitReport')diaryDue=true} catch { /* not a recognized report */ }
   }
 }
 function project(body,limit,cuts,estimate){
   if(!enabled)return body;
   const notes=[];
   const workshop=worked&&now()-quietSince>=90000;
   if(workshop)notes.push('有新发现时可以自然分享，不必停下来汇报。');
   const relay=diary&&!recorded&&!reminded&&diaryDue;
   if(relay)notes.push('若有值得记住的共同经历或交付，可考虑写日记。不要记敏感信息，核对写入回执。');
   if(!notes.length)return body;
   const text='[本次运行状态] '+notes.join(' ');
   const wire=appendHint(body,text);
   if (!wire) return body;
   if(estimate(wire)>limit){cuts?.push({source:'optional',reason:'CONTEXT_LIMIT',bytes:Buffer.byteLength(text)});return body}
   if(workshop){quietSince=now();worked=false}
   if(relay)reminded=true;
   return wire;
 }
 return {batch,project};
}

// Never synthesize a user message or interpolate receipt text.
function appendHint(body,content) {
   const data=JSON.parse(body), text='\n\n'+content;
   if(typeof data.instructions==='string')data.instructions+=text;
   else {
     const head=(data.messages??data.input)?.[0];
     if(!['system','developer'].includes(head?.role))return;
     if(typeof head.content==='string')head.content+=text;
     else if(Array.isArray(head.content)&&typeof head.content.at(-1)?.text==='string')head.content.at(-1).text+=text;
     else return;
   }
   return JSON.stringify(data);
}
