import { modelCheckStore } from './model-picker-popup.js';
import { normalizeAgentModels } from '../ui-system/settings/agent-model-picker-directory.js';

const sortIds = new Intl.Collator('en', {numeric:true, sensitivity:'base'});
const recentKey = 'threadfold.model.mru.v1';
let sessionRecent = [];
function recent(win) {
    try {
        const ids = JSON.parse(win.localStorage.getItem(recentKey) || '[]');
        if (Array.isArray(ids)) return ids.filter(x => typeof x === 'string');
    } catch (e) { console.debug('Model history unavailable', e.name); }
    return sessionRecent;
}
export function rememberModel(win, id) {
    if (!id) return;
    sessionRecent = [id, ...recent(win).filter(x => x !== id)].slice(0, 24);
    try { win.localStorage.setItem(recentKey, JSON.stringify(sessionRecent)); }
    catch (e) { console.debug('Model history is session-only', e.name); }
}

// One owner at a time. Settings anchors to the existing field; quick mode uses
// the existing dialog itself, not a second portal over the conversation.
const owners = new WeakMap();
export function openDirectory({anchor, panel, api, selected, choose, manage=false, onClose}) {
    const doc = anchor.ownerDocument, win = doc.defaultView;
    owners.get(doc)?.();
    const controller = new win.AbortController();
    const listen = (target, type, fn, capture=false) => target.addEventListener(type, fn, {capture,signal:controller.signal});
    const el = (tag, cls, text) => {
        const node=doc.createElement(tag); node.className=cls;
        if (text != null) node.textContent=text;
        return node;
    };
    const button = (cls, label, click) => {
        const node=el('button',cls,label); node.type='button'; node.onclick=click; return node;
    };
    const root=el('section','ar-directory'+(panel?'':' ar-directory-left'));
    root.setAttribute('role','dialog'); root.setAttribute('aria-label','选择模型');
    const header=el('div','ard-head'), list=el('div','ard-list'), tabs=el('div','ard-tabs');
    const search=el('input','ard-search'); search.type='search'; search.spellcheck=false;
    search.placeholder='搜索模型…'; search.autocomplete='off'; search.setAttribute('aria-label','搜索模型');
    const status=el('div','ard-status'); status.setAttribute('role','status'); status.hidden=true;
    const back=button('ard-back','‹　选择模型',()=>manage && !initialManage ? setMode(false) : close(true));
    const refresh=button('ard-refresh','',()=>load(true));
    refresh.title='刷新模型列表'; refresh.setAttribute('aria-label',refresh.title);
    refresh.innerHTML='<svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round"><path d="M20 10A8 8 0 1 0 19 16M20 4V10H14"/></svg>';
    refresh.hidden=!api.refreshModels;
    const initialManage=manage;
    const pool=button('ard-pool','候选管理',()=>setMode(true));
    const custom=button('ard-custom','＋ 自定义模型',()=>manual(true));
    const footer=el('div','ard-footer'); footer.append(custom,pool);
    header.append(back,refresh); root.append(header,search,tabs,status,list,footer);
    const checked=modelCheckStore.get(win);
    let tab=panel && checked.size?'常用':'全部', rows=[], favorites=new Set(), generation=0, unsubscribe;
    const customId=el('input','ard-custom-id'); customId.placeholder='输入模型 ID'; customId.spellcheck=false;
    customId.setAttribute('aria-label','自定义模型 ID');
    const apply=()=>{const id=customId.value.trim();if(id) select(id)};
    function manual(show) {
        if(show){footer.replaceChildren(customId,button('ard-apply','使用',apply),button('ard-cancel','取消',()=>manual(false)));customId.focus();}
        else {footer.replaceChildren(custom,pool);search.focus({preventScroll:true});}
    }
    function select(id){close(true);choose(id)}
    function close(focus=false){
        if(controller.signal.aborted)return;
        controller.abort(); owners.delete(doc); root.remove();
        if(typeof unsubscribe==='function')unsubscribe();
        anchor.setAttribute('aria-expanded','false');
        if(panel)panel.classList.remove('ar-browsing');
        onClose?.();
        if(focus && anchor.isConnected)anchor.focus({preventScroll:true});
    }
    function position(){
        if(!anchor.isConnected || (!panel && anchor.disabled)){close();return;}
        if(panel){
            const box=panel.parentElement.getBoundingClientRect();
            panel.style.maxHeight=Math.max(90,box.top-9-48)+'px';
            panel.style.right=Math.min(0,box.right-panel.offsetWidth-8)+'px';
            return;
        }
        const a=anchor.getBoundingClientRect();
        if(a.bottom<=48||a.top>=win.innerHeight||!a.width){close();return;}
        const w=root.offsetWidth,h=root.offsetHeight;
        root.style.left=Math.max(8,Math.min(win.innerWidth-w-8,a.right-w))+'px';
        root.style.top=Math.max(48,a.top-h-8>=48?a.top-h-8:Math.min(win.innerHeight-h-8,a.bottom+8))+'px';
    }
    function error(text=''){status.textContent=text;status.hidden=!text;}
    function setMode(next){
        manage=next;footer.hidden=manage;
        back.textContent=manage?'‹　常用候选':'‹　选择模型';
        if(!manage)tab=panel&&checked.size?'常用':'全部';
        search.value=''; render(true);search.focus({preventScroll:true});
    }
    function updatePool(){modelCheckStore.set(checked,win);render()}
    function render(center=false){
        const old=list.scrollTop;
        const q=search.value.trim().toLowerCase();
        const last=recent(win), ids=new Map(rows.map(r=>[r.id,r]));
        const groups=new Map([['全部',rows],['收藏',rows.filter(r=>favorites.has(r.id))],['最近',last.map(id=>ids.get(id)).filter(Boolean)]]);
        if(panel&&checked.size)groups.set('常用',rows.filter(r=>checked.has(r.id)));
        if(!groups.has(tab))tab='全部';
        tabs.replaceChildren();
        if(manage){
            tabs.append(el('span','ard-count',`${rows.filter(r=>checked.has(r.id)).length}/${rows.length}`),button('','全选',()=>{rows.forEach(r=>checked.add(r.id));updatePool()}),button('','清空',()=>{checked.clear();updatePool()}));
        }else for(const [name,items] of groups){
            const t=button('',name,()=>{tab=name;render(true)});
            if(name==='全部'||name==='收藏')t.append(el('small','',` ${items.length}`));
            t.setAttribute('aria-pressed',String(name===tab));tabs.append(t);
        }
        const items=(manage?rows:groups.get(tab)).filter(r=>!q||r.match.includes(q));
        const fragment=doc.createDocumentFragment();let current;
        for(const {id,info} of items){
            const active=manage?checked.has(id):id===selected;
            const row=el('div','ard-row');row.classList.toggle('is-selected',active);
            const pick=button('ard-pick','',()=>{
                if(!manage)return select(id);
                const focus=doc.activeElement===pick;
                checked.has(id)?checked.delete(id):checked.add(id); updatePool();
                if(focus)Array.from(list.querySelectorAll('.ard-pick')).find(n=>n.dataset.model===id)?.focus({preventScroll:true});
            });
            pick.title=info;pick.dataset.model=id;pick.setAttribute('aria-pressed',String(active));
            pick.append(el('span','ard-mark',active?'✓':manage?'□':''),el('span','ard-name',id));
            if(active&&!manage)current=row;
            row.append(pick);
            if(!manage && api.toggleFavoriteModel){
                const star=button('ard-star',favorites.has(id)?'★':'☆',async()=>{
                    star.disabled=true;
                    try{
                        const result=await api.toggleFavoriteModel(id);
                        if(result?.success===false||result?.error)throw Error('favorite');
                        if(!controller.signal.aborted)await load();
                    }catch{error('收藏未更新，请重试');star.disabled=false;}
                });
                star.setAttribute('aria-pressed',String(favorites.has(id)));
                star.title=favorites.has(id)?'取消收藏':'收藏';star.setAttribute('aria-label',star.title+' '+id);row.append(star);
            }
            fragment.append(row);
        }
        if(!items.length)fragment.append(el('div','ard-empty',q?'没有匹配的模型':tab==='最近'&&!manage?'暂无最近选择':tab==='收藏'&&!manage?'暂无收藏':tab==='常用'&&!manage?'候选已不可用，可切换到全部':'没有可用的模型'));
        list.replaceChildren(fragment);
        const rowHeight=current?.offsetHeight || 1;
        const lead=Math.max(0,Math.floor((list.clientHeight/rowHeight-1)/2));
        list.scrollTop=center && current ? current.offsetTop-lead*rowHeight : center ? 0 : old;
    }
    async function load(force=false,center=false){
        const rev=++generation;
        refresh.disabled=true;error();
        try{
            async function refreshList(){
                const reply=await api.refreshModels();
                if(reply?.success===false)throw Error(reply.catalogError||'refresh');
            }
            if(force)await refreshList();
            let raw=normalizeAgentModels(await api.getCachedModels());
            if(!raw.length&&!force&&center&&api.refreshModels){await refreshList();raw=normalizeAgentModels(await api.getCachedModels())}
            let stars;
            try { stars=await api.getFavoriteModels?.(); }
            catch { if(rev===generation&&!controller.signal.aborted)error('收藏暂不可用，仍可选择模型'); }
            if(rev!==generation||controller.signal.aborted)return;
            favorites=new Set(Array.isArray(stars)?stars:[]);
            const unique=new Map();
            for(const m of raw){
                const id=typeof m==='string'?m:m?.id;
                if(typeof id!=='string'||!id.trim())continue;
                const info=[id,m?.name,m?.provider||m?.owned_by].filter(Boolean).join(' · ');
                unique.set(id,{id,info,match:info.toLowerCase()});
            }
            rows=[...unique.values()].sort((a,b)=>sortIds.compare(a.id,b.id)||(a.id<b.id?-1:a.id>b.id?1:0));
            render(center);
         }catch(e){if(rev===generation&&!controller.signal.aborted){
            const code=/^CATALOG_HTTP_(\d{3})$/.exec(e.message)?.[1];
            error('模型列表加载失败'+(code?'（HTTP '+code+'）':'')+'，请检查列表协议、地址和密钥');render();
        }}
        finally{if(rev===generation)refresh.disabled=false;}
    }
    owners.set(doc,close);anchor.setAttribute('aria-expanded','true');
    if(panel){panel.classList.add('ar-browsing');panel.scrollTop=0;panel.append(root);}
    else doc.body.append(root);
    position();
    if(controller.signal.aborted)return null;
    setMode(manage);list.textContent='加载中…';
    listen(search,'input',()=>render(true));listen(win,'resize',position);
    if(!panel){
        listen(doc,'scroll',e=>{if(!root.contains(e.target))position()},true);
        const observer=new win.ResizeObserver(position);observer.observe(anchor);
        controller.signal.addEventListener('abort',()=>observer.disconnect(),{once:true});
    }
    listen(doc,'pointerdown',e=>{if(!root.contains(e.target)&&!anchor.contains(e.target))close()},true);
    listen(win,'blur',()=>close());
    listen(doc,'keydown',e=>{
        if(e.isComposing)return;
        if(e.key==='Escape'){
            e.preventDefault();e.stopImmediatePropagation();
            if(footer.contains(customId))manual(false);else back.click();return;
        }
        if(!root.contains(e.target))return;
        if(e.key==='Enter' && (e.target===search || e.target===customId)){
            e.preventDefault();e.stopImmediatePropagation();
            if(e.target===search)list.querySelector('.ard-pick')?.click();else apply();
        }else if(e.target!==customId && ['ArrowDown','ArrowUp'].includes(e.key)){
            const choices=[...list.querySelectorAll('.ard-pick')];if(!choices.length)return;
            e.preventDefault();e.stopImmediatePropagation();
            const i=choices.indexOf(doc.activeElement), step=e.key==='ArrowDown'?1:-1;
            choices[i<0?(step===1?0:choices.length-1):(i+step+choices.length)%choices.length].focus();
        }
    },true);
    unsubscribe=api.onModelsUpdated?.(()=>load());
    void load(false,true);
    return close;
}
