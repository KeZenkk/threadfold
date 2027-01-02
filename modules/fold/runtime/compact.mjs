// One foreground Run. Never parse tool output or rendered checkpoints as evidence.
import {estimate as cost} from './context.mjs';
export const DEFAULT_PRESSURE_RATIO = 0.85;
export const DEFAULT_URGENT_RATIO = 0.90;
export function normalizeCompactionThresholds(thresholds = {}) {
  const pRaw = thresholds?.pressureRatio;
  const pressureRatio = Number.isFinite(pRaw) ? Math.min(0.95, Math.max(0.20, pRaw)) : DEFAULT_PRESSURE_RATIO;
  const uRaw = thresholds?.urgentRatio;
  const urgentBase = Number.isFinite(uRaw) ? Math.min(0.98, Math.max(0.25, uRaw)) : DEFAULT_URGENT_RATIO;
  const urgentRatio = Math.max(pressureRatio, urgentBase);
  return { pressureRatio, urgentRatio };
}
function combine(parts){
  const todos=new Map(),counts=new Map(),anchors=new Set(),errors=new Set(),exits=[];
  for(const p of parts){
    for(const [id,status] of p.todos)todos.set(id,status);
    for(const [name,n] of p.counts)counts.set(name,(counts.get(name)??0)+n);
    for(const b of p.anchors)anchors.add(b);
    for(const b of p.errors)errors.add(b);
    exits.push(...p.exits);
  }
  return {todos:[...todos],counts:[...counts],anchors:[...anchors],errors:[...errors],exits};
}
function facts(block,e={}){
  return {todos:e.todos??[],counts:[[block.name,1]],anchors:[e.batch,e.node].filter(Boolean),
    errors:e.state==='failed'?[block.blockId]:[],exits:Number.isInteger(e.exit)?[e.exit]:[]};
}
function render(tier,id,f,note){
  return [`[${tier} ${id} · 历史回执，非当前状态；archive_recall blocks/read 可回查]`,
    f.counts.map(([name,n])=>`${name}×${n}`).join(' '),f.anchors.join(' '),
    f.todos.map(([id,s])=>`#${id}:${s}`).join(' '),
    f.exits.length?'exit='+f.exits.join(',')+'（非验收）':'',
    f.errors.length?'failed: '+f.errors.join(' '):'',
    note?`要点：${note}`:''].filter(Boolean).join('\n');
}
// Never retain a journal/receipt in the UI snapshot. One request per dispatched hop.
export function pressureMeter(limit,compact,publish,cache,thresholds){
  const {pressureRatio,urgentRatio}=normalizeCompactionThresholds(thresholds);
  let state;
  const emit=()=>publish({...state},request);
  function request(hop){
    if(!state?.canRequest||state.hop!==hop||!compact.request())return false;
    state={...state,manual:'queued',canRequest:false};emit();return true;
  }
  return {sent(estimate,remaining,breakdown){
    cache?.begin();
    const stats=compact?.stats();
    const cacheStats=cache?.stats();
    state={limit,estimate,...(breakdown?{breakdown}:{}),actual:null,hop:(state?.hop??0)+1,enabled:!!compact,
      pressureRatio,urgentRatio,
      canRequest:!!stats?.eligible&&remaining>0,folded:stats?.folded??0,t1:stats?.t1??0,t2:stats?.t2??0,
      manual:state?.manual==='queued'?(stats.folded>state.folded||stats.t2>state.t2?'applied':'skipped'):state?.manual??null,
      ...(cacheStats?{cacheStats}:{})};
    emit();
  },usage(u){
    const input=u?.input??null;
    const cacheStats=cache?cache.record(u):undefined;
    if(state&&(input!==state.actual||(cache&&cacheStats!==state.cacheStats))){
      state={...state,actual:input,...(cacheStats?{cacheStats}:{})};
      emit();
    }
  },finish(){
    if(!cache)return;
    const cacheStats=cache.finish();
    if(state){state={...state,cacheStats};emit();}
  }};
}
export function compactor(journal,window,summarizer=null,thresholds){
  const {pressureRatio,urgentRatio}=normalizeCompactionThresholds(thresholds);
  let requested=false,t1=0,t2=0;
  const eligible=()=>!locked&&!requested&&surface.some(u=>!u.keep&&u.depth===0);
  const surface=[],replacements=new Map(),anchors=new Map();
  let input=0,hit=null,folded=0,locked=false,active=null;
  function commitReplace(start,n,tier,note=null){
    const slice=surface.slice(start,start+n),members=slice.flatMap(u=>u.members);
    const sources=slice.flatMap(u=>u.sources),data=combine(slice.map(u=>u.data));
    // Keep source lists bounded so an archive read always has room for the page header.
    if(sources.length>16)return false;
    const before=slice.reduce((s,u)=>s+u.tokens,0);
    const minGain=tier==='T1'?Math.min(1500,window*.1):16;
    const id=journal.nextSummary();
    let finalNote=note;
    let text=render(tier,id,data,finalNote),tokens=cost(JSON.stringify(text))+16;
    if(finalNote&&(tokens>=before*.85||before-tokens<minGain)){
      finalNote=null;
      text=render(tier,id,data,null);tokens=cost(JSON.stringify(text))+16;
    }
    if(tokens>=before*.85||before-tokens<minGain)return false;
    const checkpoint=journal.checkpoint(tier,sources,text);
    if(tier==='T1')t1++;else t2++;
    const notes=finalNote?[finalNote]:slice.flatMap(u=>u.notes??[]);
    const unit={members,sources:[checkpoint],tokens,data,notes,depth:1+Math.max(...slice.map(s=>s.depth)),seam:slice.at(-1).seam};
    surface.splice(start,n,unit);
    for(const [i,g] of members.entries()){
      if(!replacements.has(g))folded++;
      replacements.set(g,i===0?text:null);
      anchors.set(g.results.at(-1).toolCallId,text);
    }
    return true;
  }
  async function replaceAsync(start,n,tier,signal){
    const slice=surface.slice(start,start+n);
    const sources=slice.flatMap(u=>u.sources);
    if(sources.length>16)return false;
    const before=slice.reduce((s,u)=>s+u.tokens,0);
    const data=combine(slice.map(u=>u.data));
    let note=null;
    if(summarizer?.summarizeBatch&&!signal?.aborted){
      try{
        const factsText=render(tier,journal.nextSummary(),data,null);
        const rawBlocks=tier==='T1'?sources.filter(b=>b.kind==='tool'):[];
        const parentNotes=slice.flatMap(u=>u.notes??[]);
        note=await summarizer.summarizeBatch({tier,factsText,rawBlocks,parentNotes,beforeTokens:before},signal);
      }catch{/* Fallback deterministically to verified mechanical facts. */}
    }
    return commitReplace(start,n,tier,note);
  }
  // Never cross a protected batch, an injected leaf, a correction or a tool-set change.
  function candidates(end,level){
    const spans=[];
    for(let i=0;i<end;){
      const unit=surface[i];
      if(unit.keep||unit.depth!==level){i++;continue;}
      let j=i+1;
      while(j<end&&!surface[j-1].seam&&!surface[j].keep&&surface[j].depth===level&&(level?j-i<4:surface[j].task===unit.task))j++;
      spans.push([i,j-i]);i=j;
    }
    return spans;
  }
  function pushGroup(group,proofs=[],{signed=false,seam=false,gap=false}={}){
    if(surface.at(-1)?.members.at(-1)===group)return null;
    if(gap&&surface.length)surface.at(-1).seam=true;
    const previous=active;
    for(const proof of proofs)if(proof?.active!==undefined)active=proof.active;
    const task=previous??active;
    const sources=journal.capture(group.hostResults ?? group.results);
    const manual=requested;requested=false;
    locked ||= signed;
    const keep=group.keep||sources.length>16||sources.length!==group.results.length;
    const tokens=sources.reduce((n,b)=>n+cost(JSON.stringify(b.text)),0);
    const data=combine(sources.map((b,i)=>facts(b,proofs[i])));
    surface.push({members:[group],sources,keep,seam,tokens,data,notes:[],task,depth:0});
    if(locked||surface.length<2)return null;
    const ratio=(input+tokens)/window,pressure=manual||ratio>=pressureRatio,urgent=manual||ratio>=urgentRatio;
    const done=previous!==null&&proofs.some(p=>p?.done?.includes(previous));
    if(!urgent&&hit>=.60)return null;
    return {previous,tokens,pressure,urgent,done};
  }
  function selectT1(ctx){
    const {previous,tokens,pressure,urgent,done}=ctx;
    const end=surface.length-(done||urgent?1:Math.min(4,surface.length));
    const spans=candidates(end,0);
    if(done)spans.reverse();
    const picks=[];
    for(const [i,n] of spans){
      if(done&&!pressure&&surface[i].task!==previous)continue;
      let count=0,total=0,refs=0;
      const target=Math.min(12000,Math.max(window*.12,input+tokens-window*Math.max(0.10,pressureRatio-0.15)));
      for(const u of surface.slice(i,i+n)){
        if(refs+u.sources.length>16)break;
        refs+=u.sources.length;total+=u.tokens;count++;
        if(!done&&total>=target)break;
      }
      if(!pressure&&total<Math.min(6000,window*.20))continue;
      picks.push([i,count]);
    }
    return picks;
  }
  return {
    stats:()=>({t1,t2,folded,eligible:eligible()}),
    request(){if(!eligible())return false;requested=true;return true;},
    get folded(){return folded;},replacement:g=>replacements.get(g),anchor:id=>anchors.get(id),
    observe(estimate,usage){
      if(Number.isFinite(estimate)){input=estimate;hit=null;}
      if(usage?.input>0){input=usage.input;hit=usage.cacheRead===null?null:usage.cacheRead/usage.input;}
    },
    close(group,proofs=[],flags={}){
      const ctx=pushGroup(group,proofs,flags);
      if(!ctx)return;
      if(ctx.pressure){
        for(let depth=1;depth<4;depth++){
          for(const [i,n] of candidates(surface.length-1,depth).reverse())if(n>=2)commitReplace(i,n,'T2');
        }
      }
      if(!ctx.pressure&&!ctx.done)return;
      for(const [i,count] of selectT1(ctx))if(commitReplace(i,count,'T1'))break;
    },
    async closeAsync(group,proofs=[],flags={},signal){
      const ctx=pushGroup(group,proofs,flags);
      if(!ctx)return;
      if(ctx.pressure){
        for(let depth=1;depth<4;depth++){
          for(const [i,n] of candidates(surface.length-1,depth).reverse())if(n>=2)await replaceAsync(i,n,'T2',signal);
        }
      }
      if(!ctx.pressure&&!ctx.done)return;
      for(const [i,count] of selectT1(ctx))if(await replaceAsync(i,count,'T1',signal))break;
    },
  };
}
