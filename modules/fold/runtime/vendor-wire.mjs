export {nativeResponse} from './vendor-events.mjs';

export function nativeHeaders(api, authorization) {
  if (!api) return {authorization};
  if (!authorization.startsWith('Bearer ')) throw Error('FORBIDDEN');
  const key = authorization.slice(7);
  if (api === 'gemini') return {'x-goog-api-key':key};
  if (api === 'anthropic') return {'x-api-key':key,'anthropic-version':'2023-06-01'};
  throw Error('FORBIDDEN');
}
function parts(content,google) {
  const out=[];
  for(const part of Array.isArray(content)?content:[{type:'text',text:content}]){
    if(part.type==='text') {
      if(part.text) out.push(google?{text:part.text}:{type:'text',text:part.text});
      continue;
    }
    const match=part.type==='image_url' && /^data:(image\/(?:webp|png|jpeg|gif));base64,([a-z0-9+/]+=*)$/i.exec(part.image_url.url);
    if(!match) throw Error('UNSUPPORTED_ATTACHMENT');
    const [,mimeType,data]=match;
    out.push(google?{inlineData:{mimeType,data}}:{type:'image',source:{type:'base64',media_type:mimeType,data}});
  }
  return out;
}
function transcript(rows,google){
  const system=[], messages=[], calls=new Map();
  for (const m of rows) {
    if (m.role==='system'||m.role==='developer'){system.push(...parts(m.content,google));continue;}
    const role=m.role==='assistant'?(google?'model':'assistant'):'user';
    let blocks=[];
    if(m.role==='tool') {
      const id=m.tool_call_id, info=calls.get(id);
      if(!info) throw Error('INVALID_PREFIX');
      blocks.push(google?{functionResponse:{...info,response:{result:m.content}}}:{type:'tool_result',tool_use_id:id,content:m.content});
      calls.delete(id);
    } else if (m.tool_calls?.length) {
      // Only replay the exact native block sequence captured for this hop, not draft text.
      const original=m.reasoning_opaque && JSON.parse(m.reasoning_opaque);
      if(!Array.isArray(original))throw Error('INVALID_PREFIX');
      const actual=original.filter(p=>google?p.functionCall:p.type==='tool_use');
      if(actual.length!==m.tool_calls.length)throw Error('INVALID_PREFIX');
      for(const [i,t] of m.tool_calls.entries()){
        const part=google?actual[i].functionCall:actual[i];
        if(t.function.name!==part.name || (part.id && t.id!==part.id) || calls.has(t.id)) throw Error('INVALID_PREFIX');
        calls.set(t.id,{name:part.name,...(part.id?{id:part.id}:{})});
      }
      blocks=original;
    } else blocks=parts(m.content,google);
    if(!blocks.length)continue;
    const prop=google?'parts':'content';
    if(messages.at(-1)?.role===role)messages.at(-1)[prop].push(...blocks);
    else messages.push({role,[prop]:blocks});
  }
  if(calls.size || !messages.length)throw Error('INVALID_PREFIX');
  return {system,messages};
}
export function nativeBody(profile,body,stats){
  if (!profile.desktop || profile.responses || profile.transport.interrupt || body.stream!==profile.nativeStream) throw Error('FORBIDDEN');
  const google=profile.nativeApi==='gemini';
  const {system,messages}=transcript(body.messages,google);
  const tools=body.tools?.map(({function:f})=>({name:f.name,description:f.description,[google?'parametersJsonSchema':'input_schema']:f.parameters}));
  const {model,stream,max_tokens,temperature,top_p,reasoning_effort:effort}=body;
  const off=effort && ['none','off','disabled','0'].includes(effort.toLowerCase());
  const numeric=/^\d{1,7}$/.test(effort);
  if(google){
    const generationConfig={temperature,topP:top_p,maxOutputTokens:max_tokens};
    if(effort){
      if(off)generationConfig.thinkingConfig={thinkingBudget:0};
      else if(numeric)generationConfig.thinkingConfig={thinkingBudget:Number(effort)};
      else if(/gemini-2\.5/i.test(model) && ['low','medium','high'].includes(effort))generationConfig.thinkingConfig={thinkingBudget:({low:1024,medium:4096,high:8192})[effort]};
      else generationConfig.thinkingConfig={thinkingLevel:effort.toUpperCase()};
      // Gemini returns public thought summaries only on request. Keep default and zero-budget modes untouched.
      if (generationConfig.thinkingConfig.thinkingBudget !== 0) generationConfig.thinkingConfig.includeThoughts = true;
    }
    if (stats) stats.requested = generationConfig.thinkingConfig?.includeThoughts === true;
    return JSON.stringify({contents:messages,generationConfig,...(system.length?{systemInstruction:{parts:system}}:{}),...(tools?.length?{tools:[{functionDeclarations:tools}]}:{})});
  }
  const data={model,stream,max_tokens:max_tokens??8192,messages};
  if(system.length)data.system=system;
  if(tools?.length)data.tools=tools;
  if(off)data.thinking={type:'disabled'};
  else if(effort){
    if(numeric){
      const budget_tokens=Number(effort);
      if(budget_tokens<1024 || budget_tokens>=data.max_tokens)throw Error('INVALID_THINKING_BUDGET');
      data.thinking={type:'enabled',budget_tokens};
    } else {
      data.thinking={type:'adaptive'};
      data.output_config={effort};
    }
  }
  if(!effort || off){
    if(temperature!==undefined)data.temperature=Math.min(temperature,1);
    else if(top_p!==undefined)data.top_p=top_p;
  }
  if (stats) stats.requested = ['enabled','adaptive'].includes(data.thinking?.type);
  return JSON.stringify(data);
}
