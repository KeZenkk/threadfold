const labels={408:'请求超时',429:'上游限流',500:'服务错误',502:'网关异常',503:'服务繁忙',504:'网关超时',529:'上游过载'};
const time=ms=>`${(ms/1000).toFixed(1)}s`;
function node(parent,tag,text,css='') {
    const el=parent.ownerDocument.createElement(tag);
    el.style.cssText=css;
    if(text)el.textContent=text;
    parent.append(el);
    return el;
}
const host=row=>row.querySelector('.details-and-bubble-wrapper')||row;
const style='align-self:stretch;max-width:100%;box-sizing:border-box;font-size:.91em;line-height:1.6;margin:5px 0;padding:6px 10px;border-radius:7px;background:color-mix(in srgb,currentColor 5%,transparent);font-variant-numeric:tabular-nums;white-space:normal;';

export function mountWaiting(row,info,submit){
    const box=node(host(row),'div','',style+'color:var(--primary-text,inherit)');
    box.dataset.foldWait=info.ticket;
    const top=node(box,'div','','display:flex;align-items:center;flex-wrap:wrap;gap:5px 10px');
    const label=node(top,'span','','font-weight:600;color:var(--fold-wait-ink,inherit)');
    label.setAttribute('role','status');
    const controls=node(top,'div','','margin-left:auto;display:flex;gap:8px;align-items:center');
    const action=(title,type)=>{
        const b=node(controls,'button',title,'color:inherit;cursor:pointer;font:inherit;font-size:.92em;background:transparent;border:none;padding:2px 4px;');
        b.type='button';b.dataset.vcpSystemControl='true';
        b.addEventListener('click',async e=>{
            e.stopPropagation();if(b.disabled||!box.isConnected)return;
            b.disabled=true;
            try{const r=await submit(type);if(!r?.success&&box.isConnected){b.disabled=false;b.title='等待状态已变化，请核对当前进度';}}
            catch{b.disabled=false;b.title='操作未确认，请核对当前进度';}
        });return b;
    };
    const now=action('立即重试','now');
    if(!info.manual){now.disabled=true;now.title='上游指定了等待时间';now.style.opacity='.52';now.style.cursor='not-allowed';}
    action('停止','stop');
    const track=node(box,'div','','position:relative;margin:7px 0;background:#8598a52e;border-radius:4px;height:4px;overflow:hidden');
    const bar=node(track,'div','','height:100%;background:linear-gradient(90deg,#dc9146,#f7d293);transform-origin:left center');
    const left=Math.max(0,info.until-Date.now());
    const start=Math.min(1,left/info.wait);
    if(bar.animate)bar.animate([{transform:`scaleX(${start})`},{transform:'scaleX(0)'}],{duration:left,fill:'forwards'});
    const steps=node(box,'div','','display:flex;gap:4px;align-items:center');
    for(let i=1;i<=5;i++)node(steps,'span','',`height:5px;width:20px;border-radius:3px;background:${i<info.attempt?'#db9245':i===info.attempt?'#f6c379':'#8796ab44'}`);
    node(steps,'span',`第 ${info.attempt} / 5 次`+(info.manual?'':' · 按上游要求等待'),'font-size:.88em;margin-left:6px;opacity:.85');
    const countdown=()=>{label.textContent=`↻ HTTP ${info.status} · ${labels[info.status]||'上游异常'} · ${Math.max(0,Math.ceil((info.until-Date.now())/1000))} 秒后重试`;};
    let phase, motion;
    const update=(next=info)=>{
        if(!next.phase){ countdown(); return; }
        if(phase===next.phase)return;
        phase=next.phase;box.dataset.retryPhase=phase;
        now.disabled=true;now.hidden=true;
        label.textContent='↻ HTTP '+info.status+' · '+(phase==='ready'?'准备重试':'正在重试 · 等待上游响应');
        label.style.color='light-dark(#275994,#9bc9fa)';
        steps.lastElementChild.textContent='本次请求 · 第 '+info.attempt+' / 5 次';
        for(const dot of Array.from(steps.children).slice(0,info.attempt))dot.style.background='#78addb';
        if(!motion){
            bar.getAnimations?.().forEach(animation=>animation.cancel());
            bar.style.cssText='height:100%;width:44%;background:linear-gradient(90deg,transparent,#7dbbf0,transparent)';
            if(bar.animate&&!row.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
                motion=bar.animate([{transform:'translateX(-100%)'},{transform:'translateX(230%)'}],{duration:1450,iterations:Infinity});
        }
    };
    update();box.updateRetry=update;return box;
}
export function mountRetryHistory(row,message){
    const log=message?.foldRetries;
    if(!Array.isArray(log)||!log.length||!row)return;
    const wrap=host(row);
    if(wrap.querySelector(':scope > [data-fold-retries]'))return;
    const ok=message.finishReason==='completed',cancel=message.finishReason==='cancelled';
    const details=node(wrap,'details','',style);details.dataset.foldRetries='1';
    const count=log.filter(x=>x.result!==0||x.ms!==0).length;
    const sum=log.reduce((n,x)=>n+x.waited,0);
    const state=ok?'已恢复':cancel?'已停止':'未完成';
    const title=node(details,'summary',`↻ ${state} · HTTP ${log[0].status} · 本轮累计重试 ${count} 次 · 等待 ${time(sum)}`,'cursor:pointer;font-weight:500;');
    title.style.color=ok?'light-dark(#087863,#81d6b7)':cancel?'inherit':'light-dark(#a62b22,#f99c8e)';
    details.open=!ok&&!cancel;
    for(const x of log){
        const outcome=x.result?`HTTP ${x.result}（${time(x.ms)}）`:x.ms?'未收到响应':'未发出';
        node(details,'div',`第 ${x.attempt} 次 · ${x.status} ${labels[x.status]||''}（${time(x.elapsed)}）→ 等待 ${time(x.waited)} → ${outcome}`,'margin:4px 0 0;font-size:.93em;opacity:.9');
    }
}
