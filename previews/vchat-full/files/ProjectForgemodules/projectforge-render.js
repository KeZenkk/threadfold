'use strict';
window.forgeRender = (() => {
// These classic scripts share one window. Entries die with their DOM nodes.
const forgeRowKeys = new WeakMap();
function syncForgeRows(host, rows, idOf, fieldsOf, html, patch) {
    const old = new Map();
    for (const node of host.children) {
        const item = forgeRowKeys.get(node);
        if (item) old.set(item.id, node);
    }
    const stamp = row => JSON.stringify(fieldsOf(row));
    if (!old.size) {
        host.innerHTML = rows.map(html).join('');
        let i = 0;
        for (const node of host.children) {
            const row = rows[i++];
            forgeRowKeys.set(node, {id:idOf(row), stamp:stamp(row)});
        }
        return;
    }
    let cursor = host.firstElementChild;
    for (const row of rows) {
        const id = idOf(row), key = stamp(row);
        let node = old.get(id);
        if (node && forgeRowKeys.get(node).stamp !== key && patch?.(node,row,forgeRowKeys.get(node).stamp)) {
            forgeRowKeys.get(node).stamp = key;
        }
        if (!node || forgeRowKeys.get(node).stamp !== key) {
            const tpl = document.createElement('template');
            tpl.innerHTML = html(row);
            const next = tpl.content.firstElementChild;
            forgeRowKeys.set(next, {id, stamp:key});
            if (node) {
                if (cursor === node) cursor = next;
                node.replaceWith(next);
            }
            node = next;
        }
        if (cursor !== node) host.insertBefore(node, cursor);
        cursor = node.nextElementSibling;
        old.delete(id);
    }
    for (const node of old.values()) node.remove();
}

// One scheduler for native tables and timeline pages. Data lives outside mounted rows.
function createForgeWindow(history=false) {
    let current;
    const chunk=history?10:24;
    function release() {
        current?.dispose();
        current = null;
    }
    function mount(table, files, rowHtml, opened) {
        release();
        const scroller = table.closest('.tab-body');
        if (!history && (files.length <= 120 || !scroller || !window.ResizeObserver)) {
            table.createTBody().innerHTML = files.map(rowHtml).join('');
            return;
        }
        if(!history) table.setAttribute('aria-rowcount',files.length + 1);
        const blocks = [], live = new Set();
        const lifetime = new AbortController();
        const options = {signal:lifetime.signal};
        let frame = 0, full = false;
        function collapse(block, height) {
            if(history){block.body.style.height=height+'px';block.body.replaceChildren();}
            else block.body.innerHTML = `<tr aria-hidden="true"><td colspan="4" style="height:${height}px;padding:0;border:0"></td></tr>`;
            live.delete(block);
        }
        function expand(block) {
            const {start,end,body} = block;
            live.add(block);
            if (history) {
                body.style.height='';
                body.innerHTML=rowHtml(files.slice(start,end));
                if(opened.size) for(const el of body.querySelectorAll('.tl-item')){
                    const prior=opened.get(el.dataset.batch);
                    if(prior){el.replaceWith(prior);opened.delete(el.dataset.batch);}
                }

                return;
            }
            body.innerHTML = files.slice(start,end).map(rowHtml).join('');
            let n = start + 2;
            for (const tr of body.rows) tr.setAttribute('aria-rowindex',n++);

        }
        function append(from){
            for(let start=from;start<files.length;start+=chunk){
                const end=Math.min(files.length,start+chunk);
                const body=history?document.createElement('div'):table.createTBody();
                if(history){body.style.display='flow-root';table.append(body);}
                const block={start,end,body};
                blocks.push(block);
                if(full) expand(block);else collapse(block,(end-start)*(history?108:36));
            }
            schedule();
        }
        function paint() {
            frame = 0;
            if (full || !table.isConnected || !scroller.clientHeight || !table.offsetWidth) return;
            const zone = scroller.getBoundingClientRect(), margin = Math.max(480,zone.height);
            const end = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2;
            // All geometry reads precede all writes. Preserve selection while copying.
            const selection = document.getSelection();
            let lo=0, hi=blocks.length;
            while(lo<hi){
                const mid=(lo+hi)>>>1;
                if(blocks[mid].body.getBoundingClientRect().bottom < zone.top-margin)lo=mid+1;
                else hi=mid;
            }
            const wanted=new Set();
            for(let i=lo;i<blocks.length;i++){
                const block=blocks[i];
                if(block.body.getBoundingClientRect().top>zone.bottom+margin) break;
                wanted.add(block);
            }
            const retire=[];
            for(const block of live){
                if(wanted.has(block)||block.body.contains(document.activeElement))continue;
                if(history && block.body.querySelector('.tl-item.open'))continue;
                if(selection&&!selection.isCollapsed&&selection.containsNode(block.body,true))continue;
                retire.push([block,block.body.getBoundingClientRect().height]);
            }
            let changed=retire.length>0;
            for(const [block,height] of retire)collapse(block,height);
            for(const block of wanted)if(!live.has(block)){expand(block);changed=true;}
            if (changed) {
                if (end) scroller.scrollTop = scroller.scrollHeight;
                schedule();
            }
        }
        function schedule() { if (!frame && !full && table.closest('.tab-pane')?.classList.contains('active')) frame = requestAnimationFrame(paint); }
        function revealAll() {
            if (!table.offsetWidth) return;
            full = true;
            for (const block of blocks) if (!live.has(block)) expand(block);
        }
        window.addEventListener('beforeprint',revealAll,options);
        window.addEventListener('afterprint',()=>{full=false;schedule();},options);
        window.addEventListener('keydown',e=>{
            if ((e.ctrlKey || e.metaKey) && ['f','a'].includes(e.key.toLowerCase())) revealAll();
            if (e.key === 'Escape') { full = false; schedule(); }
        },options);
        scroller.addEventListener('scroll',schedule,{...options,passive:true});
        const resize = new ResizeObserver(schedule);
        resize.observe(scroller);
        resize.observe(table);
        append(0);
        current = {append,pause(){full=false;cancelAnimationFrame(frame);frame=0;},resume(){ cancelAnimationFrame(frame);paint(); },dispose(){
            lifetime.abort();resize.disconnect();cancelAnimationFrame(frame);
        }};
    }
    return {mount,release,append:from=>current?.append(from),pause(){current?.pause();},resume(){current?.resume();}};
}
return {syncForgeRows,forgeFiles:createForgeWindow(),forgeHistory:createForgeWindow(true)};
})();