import assert from 'node:assert/strict';

// Existing scenarios describe logical messages. Assert the wire before projecting
// a semantic view for those scenarios; never use this adapter in the runtime.
export function transcript(req,body) {
  assert.equal(req.url,'/v1/responses');
  assert.equal(body.store,false);
  assert(!('messages' in body || 'previous_response_id' in body || 'conversation' in body));
  const messages=[];
  for(const item of body.input){
    if(item.type==='function_call'){
      assert.equal(typeof item.arguments,'string');
      const call={id:item.call_id,type:'function',function:{name:item.name,arguments:item.arguments}};
      const last=messages.at(-1);
      if(last?.role==='assistant')(last.tool_calls??=[]).push(call);
      else messages.push({role:'assistant',content:'',tool_calls:[call]});
    }else if(item.type==='function_call_output'){
      messages.push({role:'tool',tool_call_id:item.call_id,content:item.output});
    }else if(item.type==='reasoning'){
      messages.push(item);
    }else {
      const {role,content}=item;
      if(typeof content==='string')messages.push({role,content});
      else if(content.length===1&&content[0].type!=='input_image')messages.push({role,content:content[0].text});
      else messages.push({role,content:content.map(x=>x.type==='input_image'?{type:'image_url',image_url:{url:x.image_url}}:{type:'text',text:x.text})});
    }
  }
  return {model:body.model,stream:body.stream,messages,tools:body.tools?.map(tool=>{
    assert.equal(tool.type,'function');assert.equal(tool.strict,false);return {type:'function',function:tool};
  })};
}

export function reply(id,message,usage) {
  const output=[];
  if(message.content)output.push({type:'message',id:'msg_'+id,status:'completed',role:'assistant',content:[{type:'output_text',text:message.content,annotations:[]}]});
  for(const call of message.tool_calls??[]){
    if(call.thought_signature)output.push({type:'reasoning',id:'rs_'+call.id,summary:[],encrypted_content:call.thought_signature});
    output.push({type:'function_call',id:'fc_'+call.id,status:'completed',call_id:call.id,...call.function});
  }
  return JSON.stringify({object:'response',id:'resp_'+id,status:'completed',output,usage:usage&&{
    input_tokens:usage.prompt_tokens,output_tokens:usage.completion_tokens,input_tokens_details:{cached_tokens:usage.prompt_cache_hit_tokens}
  }});
}
