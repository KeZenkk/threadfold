// One foreground Run. Never parse tool output or rendered checkpoints as evidence.
import {estimate as cost} from './context.mjs';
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
function render(tier,id,f){
  return [`[${tier} ${id} · 历史回执，非当前状态；archive_recall blocks/read 可回查]`,
    f.counts.map(([name,n])=>`${name}×${n}`).join(' '),f.anchors.join(' '),
    f.todos.map(([id,s])=>`#${id}:${s}`).join(' '),
    f.exits.length?'exit='+f.exits.join(',')+'（非验收）':'',
    f.errors.length?'failed: '+f.errors.join(' '):''].filter(Boolean).join('\n');
}
// Never retain a journal/receipt in the UI snapshot. One request per dispatched hop.
export function pressureMeter(limit,compact,publish){
  let state;
  const emit=()=>publish({...state},request);
  function request(hop){
    if(!state?.canRequest||state.hop!==hop||!compact.request())return false;
    state={...state,manual:'queued',canRequest:false};emit();return true;
  }
  return {sent(estimate,remaining){
    const stats=compact?.stats();
    state={limit,estimate,actual:null,hop:(state?.hop??0)+1,enabled:!!compact,
      canRequest:!!stats?.eligible&&remaining>0,folded:stats?.folded??0,t1:stats?.t1??0,t2:stats?.t2??0,
      manual:state?.manual==='queued'?(stats.folded>state.folded||stats.t2>state.t2?'applied':'skipped'):state?.manual??null};
    emit();
  },usage({input}){
    if(state&&input!==state.actual){state={...state,actual:input};emit();}
  }};
}
export function compactor(journal,window){
  let requested=false,t1=0,t2=0;
  const eligible=()=>!locked&&!requested&&surface.some(u=>!u.keep&&u.depth===0);
  const surface=[],replacements=new Map(),anchors=new Map();
  let input=0,hit=null,folded=0,locked=false,active=null;
  function replace(start,n,tier){
    const slice=surface.slice(start,start+n),members=slice.flatMap(u=>u.members);
    const sources=slice.flatMap(u=>u.sources),data=combine(slice.map(u=>u.data));
    // Keep source lists bounded so an archive read always has room for the page header.
    if(sources.length>16)return false;
    const before=slice.reduce((s,u)=>s+u.tokens,0);
    const text=render(tier,journal.nextSummary(),data),tokens=cost(JSON.stringify(text))+16;
    if(tokens>=before*.85||before-tokens<(tier==='T1'?Math.min(1500,window*.1):16))return false;
    const checkpoint=journal.checkpoint(tier,sources,text);
    if(tier==='T1')t1++;else t2++;
    const unit={members,sources:[checkpoint],tokens,data,depth:1+Math.max(...slice.map(s=>s.depth)),seam:slice.at(-1).seam};
    surface.splice(start,n,unit);
    for(const [i,g] of members.entries()){
      if(!replacements.has(g))folded++;
      replacements.set(g,i===0?text:null);
      anchors.set(g.results.at(-1).toolCallId,text);
    }
    return true;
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
  return {
    stats:()=>({t1,t2,folded,eligible:eligible()}),
    request(){if(!eligible())return false;requested=true;return true;},
    get folded(){return folded;},replacement:g=>replacements.get(g),anchor:id=>anchors.get(id),
    observe(estimate,usage){
      if(Number.isFinite(estimate)){input=estimate;hit=null;}
      if(usage?.input>0){input=usage.input;hit=usage.cacheRead===null?null:usage.cacheRead/usage.input;}
    },
    close(group,proofs=[],{signed=false,seam=false,gap=false}={}){
      if(surface.at(-1)?.members.at(-1)===group)return;
      if(gap&&surface.length)surface.at(-1).seam=true;
      const previous=active;
      for(const proof of proofs)if(proof?.active!==undefined)active=proof.active;
      const task=previous??active;
      const sources=journal.capture(group.results);
      const manual=requested;requested=false;
      locked ||= signed;
      const keep=group.keep||sources.length>16||sources.length!==group.results.length;
      const tokens=sources.reduce((n,b)=>n+cost(JSON.stringify(b.text)),0);
      const data=combine(sources.map((b,i)=>facts(b,proofs[i])));
      surface.push({members:[group],sources,keep,seam,tokens,data,task,depth:0});
      if(locked||surface.length<2)return;
      const ratio=(input+tokens)/window,pressure=manual||ratio>=.85,urgent=manual||ratio>=.90;
      const done=previous!==null&&proofs.some(p=>p?.done?.includes(previous));
      if(!urgent&&hit>=.60)return;
      if(pressure){
        for(let depth=1;depth<4;depth++){
          for(const [i,n] of candidates(surface.length-1,depth).reverse())if(n>=2)replace(i,n,'T2');
        }
      }
      if(!pressure&&!done)return;
      const end=surface.length-(done||urgent?1:Math.min(4,surface.length));
      const spans=candidates(end,0);
      if(done)spans.reverse();
      for(const [i,n] of spans){
        if(done&&!pressure&&surface[i].task!==previous)continue;
        let count=0,total=0,refs=0;
        const target=Math.min(12000,Math.max(window*.12,input+tokens-window*.70));
        for(const u of surface.slice(i,i+n)){
          if(refs+u.sources.length>16)break;
          refs+=u.sources.length;total+=u.tokens;count++;
          if(!done&&total>=target)break;
        }
        if(!pressure&&total<Math.min(6000,window*.20))continue;
        if(replace(i,count,'T1'))break;
      }
    },
  };
}
