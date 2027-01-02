// The desktop owns replay. Never attach a hosted conversation or previous_response_id.
export function encodeResponses(body, stream) {
  if (!Array.isArray(body.input) || body.stream !== true || body.store !== false ||
      body.previous_response_id != null || body.conversation != null) throw Error('FORBIDDEN');
  const {model,input,tools,temperature,top_p,max_output_tokens,reasoning} = body;
  // Pi's default strict function schemas are not appropriate for open VAbility packs.
  for (const tool of tools ?? []) {
    if (tool.type !== 'function') throw Error('FORBIDDEN');
    tool.strict = false;
  }
  return {stream,body:JSON.stringify({model,input,tools,temperature,top_p,max_output_tokens,
    reasoning,include:['reasoning.encrypted_content'],store:false,stream})};
}

// The SDK always reads SSE. Emit the same item and terminal events for a JSON reply.
export function responsesJSON(bytes, fail) {
  let response;
  try {response=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));}
  catch {fail('INVALID_RESPONSE');}
  if (!response || response.error || response.status === 'failed') fail('GATEWAY_ERROR');
  if (response.status === 'incomplete') fail(response.incomplete_details?.reason==='max_output_tokens'?'OUTPUT_LIMIT':'INCOMPLETE');
  if (response.status !== 'completed' || !Array.isArray(response.output)) fail('INVALID_RESPONSE');
  const frames=[];
  const emit=(type,fields)=>frames.push(`data: ${JSON.stringify({type,...fields})}\n\n`);
  response.output.forEach((item,output_index)=>{
    if (!item || !['message','reasoning','function_call'].includes(item.type)) fail('INVALID_RESPONSE');
    emit('response.output_item.added',{output_index,item:{...item,arguments:undefined,content:undefined}});
    if (item.type==='message') {
      if(!Array.isArray(item.content)) fail('INVALID_RESPONSE');
      for (const part of item.content) {
        if(part?.type!=='output_text'||typeof part.text!=='string')fail('INVALID_RESPONSE');
        emit('response.output_text.delta',{output_index,delta:part.text});
      }
    }
    emit('response.output_item.done',{output_index,item});
  });
  emit('response.completed',{response});
  return Buffer.from(frames.join(''));
}

// One guard per POST. Never execute a partial, mismatched or repeated call.
export function responseEvents(capture, report, fail, displaySummary) {
  const displayed = new Set();
  function summary(index, part, text, delta = false) {
    if (!displaySummary || typeof text !== 'string' || !text || !Number.isSafeInteger(part) || part < 0) return;
    const key = `${index}:${part}`;
    const first = !displayed.has(key);
    if (first || delta) displaySummary(text, first);
    displayed.add(key);
  }
  function itemSummary(index,item) {
    if (item?.type !== 'reasoning' || !Array.isArray(item.summary)) return;
    item.summary.forEach((s,i) => { if (s?.type === 'summary_text') summary(index,i,s.text); });
  }
  const calls=new Map(), started=new Map();
  let terminal=false;
  const invalid=()=>fail('INVALID_STREAM');
  return event=>{
    if(terminal || !event || typeof event.type!=='string')return invalid();
    const {type,item,output_index:index,response}=event;
    if(type==='error'||type==='response.failed'||event.error||response?.error)return fail('GATEWAY_ERROR');
    if(type==='response.incomplete')return fail(response?.incomplete_details?.reason==='max_output_tokens'?'OUTPUT_LIMIT':'INCOMPLETE');
    if (Number.isSafeInteger(index) && index >= 0 && (!started.has(index) || started.get(index).type === 'reasoning')) {
      const part = event.summary_index ?? 0;
      if (type === 'response.reasoning_summary_text.delta') summary(index, part, event.delta, true);
      if (type === 'response.reasoning_summary_text.done') summary(index, part, event.text);
      if (type === 'response.reasoning_summary_part.done' && event.part?.type === 'summary_text') summary(index, part, event.part.text);
    }
    if(type==='response.output_item.added'||type==='response.output_item.done') {
      if(!Number.isSafeInteger(index)||index<0||!['message','reasoning','function_call'].includes(item?.type))return invalid();
      if(type==='response.output_item.added') {
        if(started.has(index))return invalid();
        started.set(index,item);
      } else {
        const prior=started.get(index);
        if(prior && (prior.type!==item.type || prior.id!==item.id))return invalid();
        if(item.type==='message' && (item.role!=='assistant'||!Array.isArray(item.content)||item.content.some(p=>p?.type!=='output_text'||typeof p.text!=='string')))return invalid();
        if(item.type==='function_call') {
          if(calls.has(index)||typeof item.arguments!=='string'||typeof item.name!=='string'||!item.name||
              typeof item.call_id!=='string'||!item.call_id|| (item.status!=null&&item.status!=='completed') ||
              (prior && (prior.call_id!==item.call_id||prior.name!==item.name)))return invalid();
          calls.set(index,item);
        }
        itemSummary(index,item);
        capture?.(index,item);
      }
    }
    if(type!=='response.completed')return;
    if(response?.status!=='completed'||!Array.isArray(response.output))return invalid();
    terminal=true;
    let count=0;
    for(const [i,row] of response.output.entries()) {
      if(row?.type!=='function_call')continue;
      const call=calls.get(i);
      if(!call||['id','call_id','name','arguments'].some(k=>call[k]!==row[k]))return invalid();
      count++;
    }
    if(count!==calls.size)return invalid();
    if (displaySummary) response.output.forEach((item,i)=>itemSummary(i,item));
    if(response.usage)report(response.usage);
  };
}
