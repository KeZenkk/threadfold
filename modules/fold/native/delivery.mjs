import {createHash} from 'node:crypto';
const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const token=x=>typeof x==='string' && /^[\w:.-]{1,180}$/.test(x);
const plain=(s,n)=>typeof s==='string'&&s.length<=n&&/\S/.test(s);
const only=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>keys.includes(k));
const fields=['role','name','id','timestamp','agentId','content','attachments','avatarUrl','avatarColor','isThinking','isGroupMessage','finishReason','_metadata'];
const metadata=['createdBy','isPluginReply','speaker_agent_id','speaker_name','isPluginIntent','createdAt'];
export function delivery(input){
  const {trigger,message:m,receipt,prompt=''}=input;
  if(!only(input,['message','trigger','topic','prompt','receipt'])||!['none','reply'].includes(trigger)||
    !only(m,fields)||!(typeof m.id==='string' && /^[a-zA-Z0-9_-]{1,120}$/.test(m.id))||!['assistant','user'].includes(m.role)||!plain(m.content,16384)||
    (m.name!==undefined&&!plain(m.name,128))||(m.timestamp!==undefined&&(!Number.isSafeInteger(m.timestamp)||m.timestamp<1))||
    (m.agentId!==undefined&&(!token(m.agentId)||m.role!=='assistant'))||
    (m.attachments!==undefined&&(!Array.isArray(m.attachments)||m.attachments.length))||
    ![undefined,false].includes(m.isThinking)||![undefined,false].includes(m.isGroupMessage)||
    ![undefined,'completed'].includes(m.finishReason)||typeof prompt!=='string'||prompt.length>4096||(prompt&&trigger!=='reply')||
    (receipt!==undefined&&(!only(receipt,['key','fingerprint'])||!token(receipt.key)||!token(receipt.fingerprint)))||
    (m._metadata!==undefined&&(!only(m._metadata,metadata)||Object.values(m._metadata).some(v=>!(typeof v==='boolean'||Number.isSafeInteger(v)||plain(v,256)))))||
    (m._metadata?.speaker_agent_id!==undefined&&m._metadata.speaker_agent_id!==m.agentId)||
    (m._metadata?.speaker_name!==undefined&&m._metadata.speaker_name!==m.name))return null;
  const name=m.name??(m.role==='user'?'用户':m.agentId??'助手');
  const key=sha(receipt?['dispatch',receipt.key]:['message',m.id]);
  const seal=sha([key,receipt?.fingerprint,m.id,m.role,m.agentId,name,m.content,trigger,prompt]);
  // Never persist renderer markup, external avatar URLs, credentials or raw dispatch tokens.
  const source={role:m.role,...(m.agentId?{agentId:m.agentId}:{}),...(m._metadata?{_metadata:{...m._metadata}}:{})};
  return {topic:input.topic,trigger,message:{id:m.id,name,timestamp:m.timestamp??Date.now(),content:m.content,role:m.role,attachments:[]},delivery:{key,seal,source,trigger,prompt}};
}
export function modelText(item,content){
  const d=item.delivery;
  if(!d||(!d.prompt&&d.source.role==='user'))return content;
  return JSON.stringify({sender:item.name,role:d.source.role,content,invitation:d.prompt});
}
