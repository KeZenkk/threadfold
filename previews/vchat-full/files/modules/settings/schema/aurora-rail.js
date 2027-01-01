import {openDirectory, rememberModel} from '../../renderer/aurora-directory.js';
export {openDirectory, rememberModel};
const defaults = () => ({mode:'default', selected:2, off:'none', levels:['低','中','高','xhigh','max'].map((label,i)=>({label,value:['low','medium','high','xhigh','max'][i]}))});
const modes = {default:'默认', off:'关闭', set:'指定档位'};
const protocols = [
 ['foldResponses','O','OpenAI Responses','/v1/responses'],
 ['foldChat','O','OpenAI Chat Completions','/v1/chat/completions'],
 ['foldGemini','G','Google Gemini','/v1beta/models/…:generateContent'],
 ['foldClaude','A','Anthropic Claude','/v1/messages']
];
export function effortLabel(s){return s.mode==='set'?s.levels[s.selected].label||s.levels[s.selected].value||'未命名':modes[s.mode]}
export function presetFor(config,model){
 const rows=config?.foldEffortPresets;
 const s=Array.isArray(rows)&&rows.find(v=>v?.model===model);
 return s&&Object.hasOwn(modes,s.mode)&&typeof s.off==='string'&&Array.isArray(s.levels)&&s.levels.length>=2&&s.levels.length<=7&&s.levels.every(v=>typeof v?.value==='string'&&typeof v.label==='string')&&Number.isInteger(s.selected)&&s.levels[s.selected]?structuredClone(s):defaults();
}
export function validEffort(s){
 const valid=v=>typeof v==='string'&&/^[a-zA-Z0-9_.-]{1,32}$/.test(v);
 return s.mode==='default'||(s.mode==='off'?valid(s.off):valid(s.levels[s.selected]?.value));
}
export function effortPanel(d,notify,quick=false){
 const make=(tag,cls,text)=>{const n=d.createElement(tag);n.className=cls;if(text!=null)n.textContent=text;return n;};
 const button=(cls,text,fn)=>{const b=make('button',cls,text);b.type='button';b.addEventListener('click',fn);return b};
 const effort=make('div','ar-effort'), current=make('span','ar-current'),line=make('div','ar-line');line.append(make('strong','','思考强度'),current);
 const tabs=make('div','ar-tabs'), range=make('input','ar-range'),marks=make('div','ar-marks');if(!quick)range.id='ar-range';range.type='range';range.min=0;range.step=1;range.setAttribute('aria-label','指定思考档位');
 effort.append(line,tabs,range,marks);
 let state=defaults(),key='';
 function select(i){state.selected=i;state.mode='set';paint()}
 function dirty(){notify(quick?structuredClone(state):state)}
 for(const [mode,label] of Object.entries(modes))tabs.append(button('ar-tab',label,()=>{state.mode=mode;paint();dirty()}));
 range.addEventListener('input',()=>{select(+range.value);if(!quick)dirty()});
 if(quick)range.addEventListener('change',dirty);
 function paint(){
  const {mode,levels,selected}=state, on=mode==='set',max=levels.length-1,p=selected/max;
  const value=effortLabel(state);
  current.textContent=value;
  [...tabs.children].forEach((b,i)=>{b.disabled=!key||(i===1&&!state.off);b.setAttribute('aria-pressed',String(Object.keys(modes)[i]===mode))});
  range.disabled=!key;range.max=max;range.value=selected;range.setAttribute('aria-valuetext',value);effort.dataset.mode=mode;
  effort.style.setProperty('--pos',(p*100)+'%');effort.style.setProperty('--glow',`hsl(${170+p*90} 84% 74%)`);

  if(marks.children.length!==levels.length)marks.replaceChildren(...levels.map((_,i)=>button('ar-mark','',()=>{select(i);dirty()})));
  levels.forEach((l,i)=>{const b=marks.children[i];b.textContent=l.label||l.value||'—';b.title=b.textContent+' · '+l.value;b.disabled=!key;b.setAttribute('aria-pressed',String(on&&i===selected))});

 }
 return {effort,range,update(id,s){key=id;state=s;paint()}};
}
export function mountAurora(form) {
 const d=form.ownerDocument, $=id=>form.querySelector('#'+id);
 const make=(tag,cls,text)=>{const n=d.createElement(tag);n.className=cls;if(text!=null)n.textContent=text;return n;};
 const button=(cls,text,fn)=>{const b=make('button',cls,text);b.type='button';b.addEventListener('click',fn);return b};
 const change=(target,type='change') => target.dispatchEvent(new d.defaultView.Event(type,{bubbles:true}));
 const model=$('agentModel'), host=$('modelContent').firstElementChild;
 let dismissDirectory;
 const face=button('ar-model-face','',openSettingsList);
 face.setAttribute('aria-haspopup','dialog');face.setAttribute('aria-expanded','false');
 function openSettingsList(){
   if(model.disabled)return;
   if(dismissDirectory){dismissDirectory(true);return}
   const api=d.defaultView.chatAPI || d.defaultView.electronAPI;
   if(!api?.getCachedModels){$('openModelSelectBtn').click();return}
   dismissDirectory=openDirectory({anchor:face,api,selected:model.value,
     choose(id){if(!model.disabled && model.isConnected){model.value=id;change(model,'input');change(model)}},
     onClose(){dismissDirectory=null}
   });
 }
 form.addEventListener('click',event=>{
   if(event.target.closest?.('#openModelSelectBtn') && (d.defaultView.chatAPI || d.defaultView.electronAPI)?.getCachedModels){
     event.preventDefault();event.stopImmediatePropagation();openSettingsList();
   }
 },true);
 const faceLabel=make('span','ar-model-name');face.append(faceLabel);
 model.hidden=true;model.tabIndex=-1;model.spellcheck=false;
 model.after(face);
 const manual=make('details','ar-manual'),custom=make('input','');
 custom.type='text';custom.spellcheck=false;custom.autocomplete='off';custom.placeholder='输入模型 ID';
 custom.setAttribute('aria-label','自定义模型 ID');
 const apply=button('ar-custom-apply','使用',()=>{if(!custom.value.trim()||model.disabled)return;model.value=custom.value.trim();change(model,'input');change(model);manual.open=false;custom.value=''});
 custom.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();apply.click()}});
 manual.append(make('summary','','自定义模型'),custom,apply);
 host.firstElementChild.after(manual);
 const meta=make('div','ar-meta');$('agentNameInput').parentElement.append(meta);
 const native=$('foldChat').closest('.agent-stream-mode-group');native.hidden=true;
 const api=make('div','ar-api'), list=make('div','ar-list');list.id='ar-list';list.hidden=true;list.setAttribute('role','listbox');list.setAttribute('aria-label','API 协议');
 const toggle=button('ar-select','',()=>show(list.hidden));toggle.setAttribute('role','combobox');toggle.setAttribute('aria-controls',list.id);toggle.setAttribute('aria-expanded','false');toggle.setAttribute('aria-label','API 协议');
 const icon=make('b','ar-badge'),name=make('span','ar-name');toggle.append(icon,name,make('span','ar-chevron','⌄'));
 let active=0;
 const protocolIndex=()=>Math.max(0,protocols.findIndex(([id])=>$(id)?.checked));
 function show(open,index=protocolIndex()){
   list.hidden=!open;toggle.setAttribute('aria-expanded',String(open)); active=index;
   for(const [i,n] of Array.from(list.children).entries())n.classList.toggle('ar-focus',open&&i===index);
   if(open)toggle.setAttribute('aria-activedescendant','ar-option-'+index);else toggle.removeAttribute('aria-activedescendant');
 }
 function choose(i){const [id]=protocols[i];if(!id||$(id).disabled)return;$(id).click();show(false);toggle.focus()}
 protocols.forEach(([id,mark,title,info],i)=>{const n=button('ar-option',null,()=>choose(i));n.id='ar-option-'+i;n.setAttribute('role','option');n.disabled=!id;n.setAttribute('aria-disabled',String(!id));const copy=make('span','',title);copy.append(make('small','',info));n.append(make('b','ar-badge',mark),copy);list.append(n)});
 toggle.addEventListener('keydown',e=>{
  if(!['ArrowUp','ArrowDown','Enter','Escape',' ','Home','End'].includes(e.key))return;
  e.preventDefault();e.stopPropagation();
  if(e.key==='Escape')show(false);else if(list.hidden)show(true);
  else if(['Enter',' '].includes(e.key))choose(active);
  else show(true,e.key==='Home'?0:e.key==='End'?protocols.length-1:(active+(e.key==='ArrowDown'?1:protocols.length-1))%protocols.length);
 });
 api.addEventListener('focusout',e=>{if(!api.contains(e.relatedTarget))show(false)});
 list.addEventListener('mousedown',e=>e.preventDefault());
 api.append(make('div','ar-caption','API 协议'),toggle,list);host.append(api);
 const controls=effortPanel(d,next=>{Object.assign(state,next);commit();change(controls.effort)});
 const editor=make('details','ar-editor'), summary=make('summary',''), rows=make('div','ar-rows');editor.append(summary,rows);
 controls.effort.append(editor,make('small','ar-hint','默认不发送；支持的档位取决于模型。'));
 host.append(controls.effort);
 let presets=new Map(),state=defaults(),key='';
 function commit(){if(key)presets.set(key,state);paint()}
 function dirty(){change(controls.effort)}
 function fields(){
  rows.replaceChildren();
  const input=(label,v,fn)=>{const n=make('input','');n.type='text';n.maxLength=32;n.value=v;n.setAttribute('aria-label',label);n.placeholder=label;n.addEventListener('input',()=>{fn(n.value.trim());commit()});n.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();n.blur()}});return n};
  state.levels.forEach((l,i)=>{const row=make('div','ar-row');const del=button('ar-del','−',()=>{state.levels.splice(i,1);if(state.selected===i)state.mode='default';if(state.selected>=i)state.selected=Math.max(0,state.selected-1);fields();commit();dirty()});del.setAttribute('aria-label','删除第'+(i+1)+'档');del.disabled=state.levels.length<=2;
   row.append(input('显示名',l.label,v=>l.label=v),input('发送值',l.value,v=>l.value=v),del);rows.append(row)});
  const add=button('ar-add','＋ 添加档位',()=>{state.levels.push({label:'新档',value:''});fields();commit();dirty();rows.querySelector('.ar-row:last-of-type input')?.focus()});add.disabled=state.levels.length>=7;
  const off=make('label','ar-off','关闭值');off.append(input('留空不可关闭',state.off,v=>{state.off=v;if(!v&&state.mode==='off')state.mode='default'}));rows.append(add,off);
 }
 function paint(){
  const idx=protocolIndex(), [,mark,title]=protocols[idx];icon.textContent=mark;name.textContent=title;toggle.disabled=!key;
  [...list.children].forEach((n,i)=>n.setAttribute('aria-selected',String(i===idx)));
  controls.update(key,state);
  meta.textContent=['Responses','Chat','Gemini','Claude'][idx]+' · 思考 '+effortLabel(state);
  summary.textContent='编辑档位 · '+state.levels.length+' 档';
 }
 function sync(){const next=model.value.trim();faceLabel.textContent=next||'选择模型';face.title=faceLabel.textContent;face.disabled=model.disabled;if(key!==next){key=next;state=presets.get(key)||defaults();editor.open=false;editor.hidden=!key;fields();show(false)}paint()}
 const content=$('paramsContent'), temp=$('agentTemperature'), dial=make('div','ar-dial'), grid=make('div','ar-grid'),main=make('div','ar-main'),extra=make('details','ar-extra');
 const stream=make('input','ar-stream');stream.id='ar-stream';stream.type='checkbox';stream.setAttribute('role','switch');stream.setAttribute('aria-label','流式输出');
 stream.addEventListener('change',()=>$(stream.checked?'agentStreamOutputTrue':'agentStreamOutputFalse').click());
 $('agentStreamOutputTrue').closest('.agent-stream-mode-group').hidden=true;
 const metersFor=[];
 const streamLine=make('label','ar-line','流式');streamLine.append(stream);temp.parentElement.querySelector('label').textContent='温度';temp.step='0.01';temp.placeholder='—';dial.append(temp.parentElement);
 for(const [id,label] of [['agentContextTokenLimit','上下文'],['agentMaxOutputTokens','最大输出']]){const n=$(id),f=n.parentElement;n.placeholder='未设置';f.querySelector('label').textContent=label;main.append(f);
   const compact=make('span','ar-compact');compact.setAttribute('aria-hidden','true');f.append(compact);
   function update(){const val=Number(n.value);const short=val>0&&val%1000000===0?val/1000000+'M':val>0&&val%1000===0?val/1000+'k':'';compact.textContent=short;f.classList.toggle('ar-short',!!short);n.title=n.value}
   n.addEventListener('input',update);metersFor.push(update);
 }
 main.append(streamLine);grid.append(dial,main);extra.append(make('summary','','Top P · Top K · 楼层上限'),...['agentTopP','agentTopK','agentContextMessageWindowSize'].map(id=>$(id).parentElement));content.append(grid,extra);
 function meters(){for(const update of metersFor)update();dial.style.setProperty('--temp',Math.max(0,Math.min(2,Number(temp.value)))*90+'deg');stream.checked=$('agentStreamOutputTrue').checked}
 temp.addEventListener('input',meters);for(const id of ['agentStreamOutputTrue','agentStreamOutputFalse'])$(id).addEventListener('change',meters);
 form.classList.add('ar-form');
 return {sync,meters,
   load(config){
     dismissDirectory?.();
     presets=new Map();
     for(const item of Array.isArray(config.foldEffortPresets)?config.foldEffortPresets:[]){
       if(typeof item?.model==='string')presets.set(item.model,presetFor(config,item.model));
     }
     manual.open=false;custom.value='';key=null;sync();meters();
   },
   acceptQuick(modelId,preset){
     if(preset)presets.set(modelId,structuredClone(preset));
     model.value=modelId;key=null;sync();change(model,'vcp-uiux-sync');
   },
   valid(){return [...presets.values()].every(validEffort)},
   draft(){return presets.size?{foldEffortPresets:structuredClone([...presets].map(([model,s])=>({...s,model})))}:{}}
 };
}
