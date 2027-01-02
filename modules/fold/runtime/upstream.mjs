const transient = new Set([408,429,500,502,503,504,529]);
const descriptions={400:'请求参数或协议不被接受',401:'密钥无效或已过期',402:'余额不足或需要付费',403:'无权访问该模型或渠道',404:'未找到接口或模型，请检查地址和协议',405:'请求方式不被支持，请检查协议',408:'上游请求超时',413:'请求过大，请减小附件或上下文',415:'不支持该内容格式',422:'请求参数校验失败',429:'请求受限，请稍后再试或检查额度',500:'模型服务内部错误',502:'网关未能连接上游',503:'模型服务暂不可用',504:'模型网关等待上游超时',529:'模型服务过载'};
const kinds={quota:'额度已用尽，请检查余额或配额',context:'超出上下文，请压缩对话或减小附件',model:'该模型不可用，请检查模型 ID 与渠道',auth:'密钥或访问权限有误',limit:'上游限流，请稍后再试',busy:'上游繁忙',params:'上游不支持当前参数，请检查思考档位和协议'};
export const maxRetries=5;
export function validRetries(rows){
  return Array.isArray(rows)&&rows.length>0&&rows.every(x=>x&&Object.keys(x).length===6&&
    [x.status,x.attempt,x.elapsed,x.waited,x.result,x.ms].every(n=>Number.isSafeInteger(n)&&n>=0)&&
    transient.has(x.status)&&x.attempt>=1&&x.attempt<=5&&(x.result===0||x.result>=100&&x.result<600));
}
export function validReport(x){return !!x && Number.isInteger(x.status)&&x.status>=400&&x.status<=599 && Number.isInteger(x.retries)&&x.retries>=0&&x.retries<=maxRetries && (x.kind===''||typeof x.kind==='string'&&Object.hasOwn(kinds,x.kind)) && ['limit','stop','terminal','deadline'].includes(x.end) && Object.keys(x).length===4;}
export function explain(x) {
  if(!validReport(x))return '';
  const why=kinds[x.kind]||descriptions[x.status]||'上游请求失败';
  const after=x.retries?'，已自动重试 '+x.retries+' 次':'';
  const end=x.end==='stop'?'，上游要求停止重试':x.end==='deadline'?'，上游要求的等待超过本次时限':'';
  return `HTTP ${x.status} · ${why}${after}${end}。`;
}
function classify(data){
  const error=data?.error??data;
  const key=[error?.code,error?.type,error?.status,typeof error==='string'?error:error?.message].filter(x=>typeof x==='string').join(' ').slice(0,2048);
  if(/insufficient_quota|billing_hard_limit|insufficient_balance|credit balance is too low|quota_exhausted|余额不足|额度已用尽|配额耗尽/i.test(key))return 'quota';
  if(/context_length_exceeded|prompt is too long|context window exceeded/i.test(key))return 'context';
  if(/model_not_found|invalid_model/i.test(key))return 'model';
  if(/invalid_api_key|authentication_error|permission_denied/i.test(key))return 'auth';
  if(/unsupported_parameter|unsupported_value/i.test(key))return 'params';
  if(/rate_limit|too many requests|限流/i.test(key))return 'limit';
  if(/overloaded_error|over capacity/i.test(key))return 'busy';
  return '';
}
// Bound diagnostics independently of the normal stream. Never log or persist response text.
export async function rejectionKind(response, signal){
  const reader=response.body?.getReader();if(!reader)return '';
  let timer;
  const sample=async()=>{
    const chunks=[];let bytes=0;
    for(;;){const {value,done}=await reader.read();if(done)break;
      bytes+=value.byteLength;if(bytes>16384)return '';chunks.push(value);}
    const text=Buffer.concat(chunks).toString('utf8');
    try{return classify(JSON.parse(text));}catch(e){if(!(e instanceof SyntaxError))throw e;return classify(text);}
  };
  try{return await Promise.race([sample(),new Promise(resolve=>{timer=setTimeout(()=>resolve(''),1000);})]);}
  catch(e){signal.throwIfAborted();if(e instanceof TypeError||e.name==='AbortError')return '';throw e;}
  finally{clearTimeout(timer);void reader.cancel().catch(()=>{});}
}
export function decision({status,headers},kind,retries,remaining){
  const stop=end=>({report:{status,kind,retries,end}});
  if(!transient.has(status)||['quota','model','context','auth','params'].includes(kind))return stop('terminal');
  if(headers.get('x-should-retry')?.trim().toLowerCase()==='false')return stop('stop');
  if(retries>=maxRetries)return stop('limit');
  const raw=headers.get('retry-after')?.trim()??'', milli=headers.get('retry-after-ms')?.trim()??'';
  const hint=/^\d+(?:\.\d+)?$/.test(raw)?Number(raw)*1000:/GMT$/i.test(raw)?Date.parse(raw)-Date.now():NaN;
  const ms=/^\d+$/.test(milli)?Number(milli):0;
  const wait=Math.ceil(Math.max(750*2**retries,Number.isNaN(hint)?0:hint,ms));
  return wait>=remaining?stop('deadline'):{wait};
}
