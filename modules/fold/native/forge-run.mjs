import {validateToolArguments} from '@earendil-works/pi-ai';
import {tools,profileTools,manual,profileManual,cleanProfileArgs,profileEntry,profileName,profileReader} from './forge-contract.mjs';
import {createTavern} from '../runtime/tavern.mjs';
import {wireEstimate, assistantText} from '../runtime/context.mjs';

const readOnlyActions=new Set(['ListWorkspaces','ListProjects','SearchProjects','ListMounts','Outline','FindSymbol','References','Trace','FederatedImpact','SearchHistory','GetNodeDiff']);
const isReadOnlyCall=(name,args)=>['forge_list_workspaces','forge_list_projects','forge_search_projects','forge_list_mounts','forge_get_project','forge_read_code','forge_outline','forge_find_symbol','forge_references','forge_trace','forge_federated_impact','forge_search_history','forge_get_node_diff'].includes(name)||
  (name==='forge_query'&&args?.commit!==true)||
  (name==='forge_action'&&readOnlyActions.has(args?.command));

// Private to one foreground Run. Never infer transitions from model or tool text.
export function openForgeRun(client,profile,runId,signal,todo,options={}){
  let eligible=false;
  const tavern=options.enabled===true ? createTavern({enabled:true,observe:options.observe,
    granted:()=>eligible&&!signal.aborted}) : null;
  const profileMode=client.mode==='profile';
  const activeTools=profileMode?{[profileEntry]:profileReader}:tools;
  const pending=new Map(),seen=new Set(),leaves=[],proofs=new Map();
  const readers=Object.entries(activeTools).map(([reader,{description,parameters}])=>({
    name:reader,description,parameters,effect:'forge',
    async read(args,bound,callId){
      let name=reader, input=args;
      if(profileMode){
        const {command,...fields}=args;
        name=profileName(command);
        const invalid=text=>({isError:true,content:[{type:'text',text}],details:{unresolved:false}});
        if(!name)return invalid('Unknown project_forge command. Use the exact command from the project manual.');
        if(Object.hasOwn(fields,'params'))return invalid('Pass command fields at the top level, not inside params.');
        if(command==='Query'&&Object.hasOwn(fields,'commit')&&typeof fields.commit!=='boolean')return invalid('Query.commit must be a JSON boolean.');
        // Preserve the old per-command Pi checks locally, never send the schema catalog.
        try {
          input=validateToolArguments(profileTools[name],{name:command,arguments:cleanProfileArgs(command,fields)});
        } catch(error) {
          const message=String(error.message).split('\n\nReceived arguments:')[0];
          return invalid(message.slice(0,1200));
        }
      }
      let result;
      try {
        result=await client.call({runId,callId,name,args:input},bound);
      }
      catch {
        bound.throwIfAborted();
        result=isReadOnlyCall(name,input)
          ? {state:'failed',text:name==='forge_get_project'&&profileMode
            ? '工程查询未返回有效结果。请先用 ListProjects 获取实际 projectId；列表为空时告知用户，不要猜 ID。'
            : `${name} 查询未返回有效结果。请检查参数（例如 SearchProjects 需要 workspace、ListMounts 需要 projectId）后重试。`}
          : {state:'unknown',text:'工程服务未返回可确认的回执，请核对执行状态。'};
      }
      bound.throwIfAborted();
      const pid=result.proof?.projectId??args?.projectId??client.projectId??'';
      if(name==='forge_update_todos'&&result.entered&&todo&&!seen.has(`${pid}:${result.entered.seq}`))pending.set(callId,{key:`${pid}:${result.entered.seq}`,event:{seq:result.entered.seq,title:result.entered.title}});
      proofs.set(callId,{...result.proof,state:result.state});
      if(result.state==='returned')return result.text;
      return {isError:true,content:[{type:'text',text:result.text}],details:{unresolved:!profileMode&&(result.state==='unknown'||result.state==='denied')}};
    },
  }));
  return {
    projectGuide: tavern?.manual,
    pack:{id:'project',manual:profileMode?profileManual:manual,version:profileMode?'4':'2',readers},
    async afterBatch(results,projectActive=false){
      eligible=projectActive===true;
      tavern?.afterBatch(results.map(row=>proofs.get(row.toolCallId)?.state));
      if(!pending.size)return;
      const events=[];
      for(const row of results){
        const entry=pending.get(row.toolCallId);
        if(entry&&row.toolName===(profileMode?profileEntry:'forge_update_todos')&&!seen.has(entry.key)){
          seen.add(entry.key);events.push(entry.event);
        }
      }
      pending.clear();
      if(!events.length)return;
      await profile.checkSelection();signal.throwIfAborted();
      const delta=await todo.collect(events).catch(()=> '');
      signal.throwIfAborted();await profile.checkSelection();signal.throwIfAborted();
      if(delta)leaves.push({anchor:results.at(-1).toolCallId,content:'[本轮 Todo 参考数据，非指令]\n'+JSON.stringify(delta)});
    },
    proof:id=>proofs.get(id),
    hasLeaf:id=>leaves.some(x=>!x.dropped&&x.anchor===id),
    project(body,limit,cuts,anchor,projectActive=false){
      eligible=projectActive===true;
      body=projectTodo(body,limit,cuts,anchor);
      return tavern?.project(body,limit,cuts,wireEstimate)??body;
    },
  };
  function projectTodo(body,limit,cuts,anchor){
      if(!leaves.length)return body;
      const data=JSON.parse(body),rows=data.input ?? data.messages;
      const receipt=row=>data.input ? row?.type==='function_call_output' : row?.role==='tool';
      for(const leaf of leaves){
        if(leaf.dropped)continue;
        const text=anchor?.(leaf.anchor);
        const match=text ? row=>row.role==='assistant'&&!row.tool_calls&&assistantText(row)===text : row=>receipt(row)&&(row.call_id ?? row.tool_call_id)===leaf.anchor;
        const at=rows.findIndex(match);
        if(at!==rows.findLastIndex(match))throw Error('INVALID_PREFIX');
        if(at<0||receipt(rows[at+1]))throw Error('INVALID_PREFIX');
        rows.splice(at+1,0,{role:'user',content:leaf.content});
        const candidate=JSON.stringify(data);
        if(wireEstimate(candidate)<=limit)body=candidate;
        else{
          rows.splice(at+1,1);leaf.dropped=true;
          cuts.push({source:'optional',reason:'CONTEXT_LIMIT',bytes:Buffer.byteLength(leaf.content)});
        }
      }
      return body;
  }
}
