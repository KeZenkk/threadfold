import {randomUUID} from 'node:crypto';

function invalid(){throw Error('INVALID_RESPONSE');}
function object(v){return v && typeof v==='object' && !Array.isArray(v);}
// Keep Pi's existing tool validation, meter, and message projection. Native HTTP
// streams are normalized here; no network request is made by this decoder.
export function nativeResponse(apiBody,api,stream,maxBytes,onFailure,stats){
  if (stats) stats.received = 0;
  const google=api==='gemini', decoder=new TextDecoder('utf-8',{fatal:true});
  const id='chatcmpl-'+randomUUID(),blocks=[];
  let size=0, buffer='', lines=[], reason='', usage={}, started=false, ended=false, open=null, rawArgs='';
  function emit(out,delta,finish_reason=null,counts){
    const event={id,object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),choices:[{index:0,delta,finish_reason}],usage:counts};
    out.enqueue(Buffer.from('data: '+JSON.stringify(event)+'\n\n'));
  }
  function text(out,s){if(typeof s!=='string')invalid();if(s)emit(out,{content:s});}
  function thought(out,s){
    if(typeof s!=='string' || !s)return;
    if(stats)stats.received++;
    emit(out,{reasoning_content:s});
  }
  function gemini(out,event){
    if(event.promptFeedback?.blockReason || event.candidates?.length>1)invalid();
    const c=event.candidates?.[0];
    if(event.usageMetadata)Object.assign(usage,event.usageMetadata);
    if(stats && event.usageMetadata?.thoughtsTokenCount != null) {
      const tokens=event.usageMetadata.thoughtsTokenCount;
      if(Number.isSafeInteger(tokens) && tokens>=0)stats.thoughtTokens=tokens;
    }
    if(!c){if(!event.usageMetadata)invalid();return;}
    if((c.index??0)!==0 || reason)invalid();
    for(const p of c.content?.parts??[]){
      if(!object(p))invalid();
      if(p.thought===true)thought(out,p.text);
      else if(p.text!==undefined && !p.thought)text(out,p.text);
      else if(!p.functionCall && !p.thought && !p.thoughtSignature)invalid();
      blocks.push(p);
    }
    if(c.finishReason)reason=c.finishReason;
  }
  function anthropic(out,e){
    if(ended)invalid();
    if(!stream){
      if(e.type!=='message' || e.role!=='assistant' || !Array.isArray(e.content))invalid();
      for(const b of e.content){
        if(b.type==='text')text(out,b.text);
        if(b.type==='thinking')thought(out,b.thinking);
        blocks.push(b);
      }
      usage=e.usage??{};reason=e.stop_reason;ended=true;return;
    }
    if(e.type==='ping')return;
    if(e.type==='error')invalid();
    if(e.type==='message_start'){
      if(started || e.message?.role!=='assistant')invalid();
      started=true; Object.assign(usage,e.message.usage);return;
    }
    if(!started)invalid();
    if(e.type==='message_stop'){if(open||!reason)invalid();ended=true;return;}
    if(e.type==='message_delta'){
      if(open || reason)invalid();
      reason=e.delta?.stop_reason;Object.assign(usage,e.usage);return;
    }
    if(reason || e.index!==blocks.length)invalid();
    if(e.type==='content_block_start'){
      if(open || !object(e.content_block))invalid();
      open=e.content_block;rawArgs='';
      if(open.type==='text')text(out,open.text??'');
      if(open.type==='thinking')thought(out,open.thinking);
      return;
    }
    if(!open)invalid();
    if(e.type==='content_block_stop'){
      if(rawArgs)open.input=JSON.parse(rawArgs);
      blocks.push(open);open=null;return;
    }
    if(e.type!=='content_block_delta')invalid();
    const d=e.delta;
    if(d.type==='text_delta' && open.type==='text'){text(out,d.text);open.text=(open.text??'')+d.text;}
    else if(d.type==='input_json_delta' && open.type==='tool_use' && typeof d.partial_json==='string')rawArgs+=d.partial_json;
    else if(d.type==='thinking_delta' && open.type==='thinking' && typeof d.thinking==='string'){
      thought(out,d.thinking);open.thinking=(open.thinking??'')+d.thinking;
    }
    else if(d.type==='signature_delta' && open.type==='thinking')open.signature=(open.signature??'')+d.signature;
    else invalid();
  }
  function accept(out,data){
    const event=JSON.parse(data);if(!object(event)||event.error)invalid();
    if(google)gemini(out,event);else anthropic(out,event);
  }
  function line(out,s){
    if(!s){if(lines.length)accept(out,lines.join('\n'));lines=[];}
    else if(s.startsWith('data:'))lines.push(s.slice(5).trimStart());
  }
  function complete(out){
    if(!google&&!ended || !reason)invalid();
    if(['MAX_TOKENS','max_tokens','model_context_window_exceeded'].includes(reason))throw Error('OUTPUT_LIMIT');
    if(google ? reason!=='STOP' : !['end_turn','stop_sequence','tool_use'].includes(reason))invalid();
    if(!google && blocks.some(b=>!['tool_use','text','thinking','redacted_thinking'].includes(b.type)))invalid();
    const ids=new Set();
    const calls=blocks.filter(p=>google?p.functionCall:p.type==='tool_use').map((p,index)=>{
      const f=google?p.functionCall:p;
      const args=google?f.args??{}:f.input;
      const cid=google&&f.id==null?'g_'+randomUUID().replaceAll('-',''):f.id;
      if(!object(args)||typeof cid!=='string'||!cid||ids.has(cid)||typeof f.name!=='string'||!f.name)invalid();
      ids.add(cid);
      return {index,id:cid,type:'function',function:{name:f.name,arguments:JSON.stringify(args)}};
    });
    if(!google && (reason==='tool_use')!==!!calls.length)invalid();
    const cached=google?usage.cachedContentTokenCount:usage.cache_read_input_tokens;
    const input=google?usage.promptTokenCount:usage.input_tokens+(cached??0)+(usage.cache_creation_input_tokens??0);
    const output=google?usage.candidatesTokenCount+(usage.thoughtsTokenCount??0):usage.output_tokens;
    const counts=Number.isSafeInteger(input)&&Number.isSafeInteger(output)?{prompt_tokens:input,completion_tokens:output,total_tokens:input+output,prompt_tokens_details:{cached_tokens:cached,cache_creation_tokens:usage.cache_creation_input_tokens}}:undefined;
    if(calls.length)emit(out,{tool_calls:calls,reasoning_opaque:JSON.stringify(blocks)});
    emit(out,{},calls.length?'tool_calls':'stop',counts);
    out.enqueue(Buffer.from('data: [DONE]\n\n'));
  }
  function guard(fn){try{fn();}catch(e){onFailure(e.message==='OUTPUT_LIMIT'||e.message==='RESPONSE_LIMIT'?e.message:'INVALID_RESPONSE');throw Error('INVALID_RESPONSE');}}
  return apiBody.pipeThrough(new TransformStream({
    transform(chunk,out){guard(()=>{
      size+=chunk.byteLength;if(size>maxBytes)throw Error('RESPONSE_LIMIT');
      buffer+=decoder.decode(chunk,{stream:true});
      if(!stream)return;
      const rows=buffer.split(/\r?\n/);buffer=rows.pop();for(const row of rows)line(out,row);
    });},
    flush(out){guard(()=>{
      buffer+=decoder.decode();
      if(!stream)accept(out,buffer);
      else {line(out,buffer);line(out,'');}
      complete(out);
    });}
  }));
}
