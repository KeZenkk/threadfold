import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {tools,profileTools,actions,validId,hash,cleanProfileArgs} from './forge-contract.mjs';
const deny=()=>{throw Error('FORGE_DENIED');};
const plain=o=>o && Object.getPrototypeOf(o)===Object.prototype;
const truncUtf8=(text,maxBytes)=>{
  const safe=String(text??'').toWellFormed();
  if(Buffer.byteLength(safe,'utf8')<=maxBytes)return safe;
  let lo=0,hi=safe.length;
  while(lo<hi){
    const mid=(lo+hi+1)>>1;
    if(Buffer.byteLength(safe.slice(0,mid),'utf8')<=maxBytes)lo=mid;else hi=mid-1;
  }
  let end=lo;
  if(end>0&&end<safe.length){
    const c=safe.charCodeAt(end-1);
    if(c>=0xd800&&c<=0xdbff)end--;
  }
  return safe.slice(0,end).toWellFormed();
};
const failedStatuses=new Set([
  'rejected','failed','error','conflict','syntaxRejected','planningRejected',
  'syntax_error','missing_root','untrusted_workspace','spawn_error',
  'unsupported','invalid_arguments','cancelled','aborted','killed','timeout',
  'result_limit','protocol_error','environment_error','ambiguous','not_executed','unknown',
]);
const evalOkStatuses=new Set(['returned','passed','exited','ok']);
const uncertainStatuses=new Set(['unknown','timeout','aborted','cancelled','killed','ambiguous']);
const singleDoing=value=>typeof value==='string'?/^#?([1-9]\d{0,8})$/.exec(value.trim())?.[1]:undefined;
// The installed service returns final rows without a 'newly doing' marker.
// Hosts with serialized writes can attest the transition using a pre-read.
export function transition(args,result,previous){
  if(args.command!=='UpdateTodos'||result?.isError||result?.success===false||result?.details?.command!=='UpdateTodos'||typeof args.doing!=='string') return;
  const raw=singleDoing(args.doing);
  if(!raw) return;
  const pid=args.projectId??result?.details?.project?.id??result?.details?.projectId;
  if(!pid||!Array.isArray(result?.details?.todos)) return;
  const seq=Number(raw);
  if(result.details.projectId!=null&&result.details.projectId!==pid) return;
  const rows=result.details.todos;
  if(states(result.details,pid)?.get(seq)!=='doing') return;
  const row=rows.find(t=>t.seq===seq);
  if(typeof row.title!=='string') return;
  if(previous){
    const old=previous.find(t=>t.seq===seq);
    if(!old||old.status==='doing'||old.id!==row.id) return;
  }else{
    // Receipt-only services must explicitly attest entry, not just 'doing'.
    const lines=result.content?.[0]?.text?.split(/\r?\n/);
    if(!lines?.[0]?.startsWith('## Todo 已更新 · ')||!lines[0].endsWith('（`'+pid+'`）')||
      !lines[1]?.replace(/^- 变更：/,'').split('，').includes(`#${raw}→doing`)||lines[2]!==`- 新进入 doing：#${raw}`||!lines[3]?.startsWith('### Todo（')) return;
  }
  const title=row.title.replace(/\s+/gu,' ').trim().slice(0,384).toWellFormed();
  if(title) return {seq:Number(raw),title};
}
const positive=x=>Number.isSafeInteger(x)&&x>0;
function states(details,projectId){
  if(!Array.isArray(details?.todos))return;
  const rows=new Map();
  for(const {seq,status,project_id} of details.todos){
    if(project_id!==projectId||!positive(seq)||rows.has(seq)||!['pending','doing','done','blocked'].includes(status))return;
    rows.set(seq,status);
  }
  return rows;
}
function proofOf(request,details,before,failed,profileMode=false){
  const proof={};
  if(details?.command!==request.command)return proof;
  const pid=request.projectId??details.projectId??details.project?.id;
  if(profileMode&&validId(pid))proof.projectId=pid;
  if(request.command==='Bash'&&Number.isSafeInteger(details.exitCode))proof.exit=details.exitCode;
  if(failed)return proof;
  if(pid&&details.projectId===pid){
    if(positive(details.batchId))proof.batch='b'+details.batchId;
    if(positive(details.nodeId))proof.node='n'+details.nodeId;
  }
  if(['UpdateTodos','GetProject'].includes(request.command)&&pid){
    const rows=states(details,pid);
    if(rows){
      const doing=[...rows].filter(([,s])=>s==='doing');
      proof.active=doing.length===1?doing[0][0]:null;
      proof.todos=[...rows].filter(([id])=>before?.has(id)?before.get(id)!==rows.get(id):id===proof.active).slice(0,32);
      proof.done=proof.todos.filter(([id,s])=>s==='done'&&before?.has(id)).map(([id])=>id);
    }
  }
  return proof;
}
function formatReceiptPart(p){
  if(p?.type==='text')return typeof p.text==='string'?p.text:'';
  const kind=p?.type||'binary';
  if(kind==='image'||kind==='image_url'){
    const url=typeof p.image_url==='string'?p.image_url:typeof p.image_url?.url==='string'?p.image_url.url:'';
    const data=typeof p.data==='string'?p.data:'';
    const mime=p.mimeType||(/^data:([^;,]+)/.exec(url)?.[1])||'image';
    const b64=data||(url.includes(',')?url.slice(url.indexOf(',')+1):'');
    const bytes=b64?Math.floor(b64.length*3/4):0;
    const sizeHint=bytes?`, ~${(bytes/1024).toFixed(1)} KB`:'';
    return `[图片附件: ${mime}${sizeHint} — 当前折页单文本工具通道暂不回传像素；PDF/Word/Excel 自动提取文本]`;
  }
  return `[非文本内容: ${kind} — 当前折页单文本工具通道暂不支持直接回传]`;
}
function parse(name,args,profileMode=false){
  const table=profileMode?profileTools:tools;
  const bad=msg=>{const e=new Error(msg);e.badArgs=true;throw e;};
  if(!Object.hasOwn(table,name)||!plain(args)) bad('invalid tool or arguments object');
  const {command,parameters}=table[name];
  const input=profileMode?cleanProfileArgs(command,args):args;
  for(const k of parameters.required) if(!Object.hasOwn(input,k)) bad(`missing required field: ${k}`);
  for(const [key,value] of Object.entries(input)){
    if(!Object.hasOwn(parameters.properties,key)){
      if(profileMode&&(command==='EditCode'||command==='CreateFile'))continue;
      bad(`unknown field: ${key}`);
    }
    if(!profileMode){
      const {type,enum:values,maxItems,minimum}=parameters.properties[key];
      if((values&&!values.includes(value))||(type==='integer'? !Number.isSafeInteger(value)||value<(minimum??1) : type==='object'? !plain(value) : type==='array'? !Array.isArray(value)||(maxItems!==undefined&&value.length>maxItems) : typeof value!==type)) bad(`invalid field type or value: ${key}`);
    }else{
      const {enum:values,maxItems}=parameters.properties[key];
      if(values&&!values.includes(value)) bad(`invalid field value: ${key}`);
      if(Array.isArray(value)&&maxItems!==undefined&&value.length>maxItems) bad(`too many items in field: ${key}`);
    }
  }
  if(command==='Query'&&Object.hasOwn(input,'commit')&&typeof input.commit!=='boolean') bad('Query.commit must be a boolean');
  const params=command?input:input.params;
  if(!command&&!actions.includes(input.command)) bad(`unsupported command: ${input.command}`);
  const blocked=profileMode
    ? /^(?:command|action|operationid|maid|valet|agent|ink|__proto__|constructor|prototype|mcp)$/i
    : /^(?:command|action|projectid|project|id|projectids|operationid|scope|workspace|maid|valet|agent|__proto__|constructor|prototype|topicid|mode|mcp)$/i;
  const badKey=Object.keys(params).find(k=>!(profileMode&&k==='ink'&&command)&&blocked.test(k.trim()));
  if(badKey) bad(`disallowed field: ${badKey}`);
  if(command==='UpdateTodos'&&!Object.keys(input).filter(k=>k!=='projectId'&&k!=='ink').length) bad('UpdateTodos requires at least one change field');
  if(command==='EditCode'&&Array.isArray(input.files)&&input.files.some(f=>!plain(f)||f.edits?.length>8)) bad('invalid files array');
  const merged={...params,command:command??input.command};
  delete merged.ink;
  if(!command&&profileMode&&input.projectId!==undefined&&merged.projectId===undefined)merged.projectId=input.projectId;
  return merged;
}
// Reject only definite omissions before invoking the service. Native action
// field names are case insensitive, and after:0 is a valid insertion point.
function missingInput(action){
  const {command}=action;
  if(command==='EvalSymbol'&&!action.symbol?.trim()){
    const i=action.path.lastIndexOf('#');
    if(i<=0||!action.path.slice(i+1).trim())return '需要 path=file#symbol 或单独提供 symbol';
  }
  if(!['RemoveFile','MoveFile','CopyCode','MoveCode'].includes(command)) return;
  const field=name=>Object.entries(action).find(([k])=>k.toLowerCase()===name)?.[1];
  if(!String(field('reason')??'').trim()) return '需要 reason（本次变动的原因）';
  if((command==='CopyCode'||command==='MoveCode')&&![field('before'),field('after')].some(v=>String(v??'').trim())) return '需要指定插入位置 before 或 after';
}
const workdirRejected=new Set(['BASH_WORKDIR','BASH_WORKDIR_NOT_FOUND','BASH_WORKDIR_NOT_DIRECTORY','BASH_WORKDIR_OUTSIDE']);
function preflightRejected(command,err){
  if(err?.code==='OUTCOME_UNKNOWN')return false;
  if(err?.pfCode!=null)return err.pfCode==='PF_PREFLIGHT_ERROR';
  return command==='Bash'&&workdirRejected.has(err?.code);
}
export function createDispatch({dir,projectId=null,agent,workspace=null,approve=async()=>false,invoke,allowTodos=false,autoApprove=false,snapshotTransitions=false}){
  const profileMode=projectId==null;
  const db=new DatabaseSync(join(dir,'operations.sqlite'));
  db.exec(`PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS ops(id TEXT PRIMARY KEY, command TEXT, digest TEXT, state TEXT, result TEXT, time INTEGER);`+
    (profileMode?'':` CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON ops(state) WHERE state='pending'`));
  const pending=db.prepare("SELECT id FROM ops WHERE state='pending'");
  const exists=db.prepare('SELECT state FROM ops WHERE id=?');
  const start=db.prepare("INSERT INTO ops VALUES(?,?,?,'pending',NULL,?)");
  const finish=db.prepare("UPDATE ops SET state=?,result=? WHERE id=? AND state='pending'");
  let busy=false;
  return {close:()=>db.close(),pending:()=>pending.get()?.id,
    acknowledge(id){if(finish.run('reconciled',null,id).changes!==1) deny();},
    async call(packet,signal){
      signal.throwIfAborted();
      if(busy||!plain(packet)||!validId(packet.callId)||!validId(packet.runId)) deny();
      const {runId,callId,name,args}=packet;
      let action;
      try { action=parse(name,args,profileMode); }
      catch(err){
        if(!profileMode) deny();
        return {state:'failed',text:`Invalid arguments for ${name}: ${err?.message||'bad arguments'}`.slice(0,2000)};
      }
      const effectiveAgent=profileMode&&validId(packet.agent)?packet.agent:agent;
      const targetProjectId=profileMode?action.projectId:projectId;
      const op=hash(JSON.stringify([targetProjectId??'global',effectiveAgent,runId,callId]));
      const command=action.command;
      const missing=missingInput(action);
      if(missing)return {state:'failed',text:`${command} failed: ${missing}，未执行。`};
      const request={...action,...(targetProjectId?{projectId:targetProjectId}:{}),maid:effectiveAgent,operationId:op};
      const digest=hash(JSON.stringify([workspace??'all',request]));
      const passive=['ListWorkspaces','ListProjects','SearchProjects','ListMounts','GetProject','ReadCode','Outline','FindSymbol','References','Trace','FederatedImpact','SearchHistory','GetNodeDiff'].includes(command)||(command==='Query'&&action.commit!==true);
      if(!passive&&(exists.get(op)||(!profileMode&&pending.get()))) deny();
      busy=true;
      try{
        if(!autoApprove&&!passive&&!(allowTodos&&command==='UpdateTodos')&&!await approve({workspace,runId,callId,request,digest},signal)) return {state:'denied',text:'Operator denied this action. Do not retry.'};
        signal.throwIfAborted();
        let before,previous;
        const meta={topicId:profileMode&&validId(packet.topicId)?packet.topicId:null,agent:effectiveAgent};
        if(command==='UpdateTodos'&&targetProjectId&&(args.done||(snapshotTransitions&&singleDoing(args.doing)))){
          try{
            const prev=await invoke({command:'GetProject',projectId:targetProjectId,maid:effectiveAgent,timeline:1},signal,meta);
            if(!prev?.isError&&prev?.success!==false&&prev?.details?.command==='GetProject'&&prev.details.project?.id===targetProjectId){
              before=states(prev.details,targetProjectId);
              if(before)previous=prev.details.todos;
            }
          }catch{ /* pre-read is best-effort only */ }
          signal.throwIfAborted();
        }
        if(!passive) start.run(op,command,digest,Date.now());
        try{
          const result=await invoke(request,signal,meta);
          const parts=result?.content;
          if(!profileMode&&!Array.isArray(parts)) deny();
          const rawText=Array.isArray(parts)
            ? parts.map(formatReceiptPart).join('\n')
            : typeof parts==='string' ? parts : result?.details ? JSON.stringify(result.details) : '';
          const text=rawText.trim()?rawText:'(empty receipt)';
          const details=result?.details??{};
          const {status,exitCode,timedOut,aborted,cancelled,signal:termination}=details;
          const external=command==='Bash'||command==='EvalSymbol';
          const uncertain=status==='unknown'||details.commit?.status==='unknown'||
            (external&&(timedOut||aborted||cancelled||termination||uncertainStatuses.has(status)));
          if(!profileMode&&(uncertain||(external&&signal.aborted))) deny();
          if(signal.aborted) signal.throwIfAborted();
          const verdict=details.truthReceipt?.verdict;
          const maskedFail=profileMode&&command==='Bash'&&exitCode===0&&['FAIL','FAKE_GREEN'].includes(verdict);
          const failed=uncertain||maskedFail||
            (command==='Bash'&&(status!=='exited'||exitCode!==0))||
            (command==='EvalSymbol'&&status!==undefined&&!evalOkStatuses.has(status))||
            !!result?.isError||result?.success===false||details.ok===false||!!details.commitError||
            (typeof status==='string'&&failedStatuses.has(status));
          const state=failed?'failed':'returned';
          const entered=!failed?transition(request,result,previous):undefined;
          const proof=proofOf(request,details,before,failed,profileMode);
          if(!passive){
            const receipt=JSON.stringify({sha256:hash(text),projectId:targetProjectId??null,batch:details.batchId??details.batch?.id,exit:details.exitCode,entered:entered?.seq,status:status??null});
            if(finish.run(state,receipt,op).changes!==1) deny();
          }
          const warnLabel=[status,timedOut?'timedOut':null,termination?`signal:${termination}`:null].filter(Boolean).join(', ')||'unknown';
          const warn=uncertain?`\n[status=${warnLabel}; confirm state before retrying mutating actions]`:maskedFail?`\n[truthReceipt=${verdict}; script exit 0 masked test failure]`:'';
          const header=`${command} ${state} ${op}${warn}\n`;
          const maxBody=Math.max(0,60000-Buffer.byteLength(header,'utf8'));
          let body=text;
          if (Buffer.byteLength(text,'utf8')>maxBody) {
            // Keep the final test receipt / diagnostics as well as the opening context.
            const tail=text.slice(-2048).replace(/^[\uDC00-\uDFFF]/,'').toWellFormed();
            const suffix='\n[TRUNCATED; not verification evidence — narrow range with file:M-N, GetProject(timeline=5), or segmented Bash]\n'+tail;
            body=truncUtf8(text,Math.max(0,maxBody-Buffer.byteLength(suffix,'utf8')))+suffix;
          }
          return {state,entered,proof,text:header+body};
        }catch(err){
          signal.throwIfAborted();
          if(passive) return {state:'failed',text:command==='GetProject' && profileMode
            ? 'GetProject failed. Use ListProjects to find a valid projectId. If empty, report that no project is registered.'
            : `${command} failed: ${truncUtf8(err?.message||'no usable service result.',2000)}`};
          if(preflightRejected(command,err)){
            finish.run('failed',JSON.stringify({pfCode:err.pfCode??err.code,preflightError:truncUtf8(err.message,300)}),op);
            return {state:'failed',text:profileMode?`${command} failed: ${truncUtf8(err.message,2000)}`:`${command} failed before execution`};
          }
          if(profileMode) finish.run('unknown',JSON.stringify({error:truncUtf8(err?.message||'unknown',300)}),op);
          return {state:'unknown',text:`UNKNOWN ${op}${profileMode&&err?.message?` (${truncUtf8(err.message,300)})`:''}: stop and reconcile; do not retry.`};
        }
      }finally{busy=false;}
    }};
}

