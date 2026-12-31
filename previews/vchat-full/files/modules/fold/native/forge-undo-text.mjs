// B (after the selected edit) is the common ancestor. Never patch display text.
// Bound both scratch storage and work. An exhausted budget is not a fuzzy match.
const CELLS=2_000_000, INF=0x3fffffff;
const overlap=()=>{throw Error('改动位置重叠或无法唯一定位，未自动撤销。请对照当前文件。');};
function parse(bytes){
    if(bytes.includes(0))throw Error('二进制文件不支持按行撤销。');
    const bom=bytes.subarray(0,3).equals(Buffer.from([239,187,191]));
    let s;
    try { s=new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
    catch(error){ if(!(error instanceof TypeError))throw error; throw Error('不是有效的 UTF-8 文本，未自动撤销。'); }
    if(/\r(?!\n)/.test(s)||(/\r\n/.test(s)&&/(?:^|[^\r])\n/.test(s)))throw Error('混合或不支持的行尾，不能可靠保留格式。');
    const eol=s.includes('\r\n')?'\r\n':'\n', end=s.endsWith('\n');
    const lines=s?s.split(eol):[];
    if(end)lines.pop();
    if(lines.length>20000)throw Error('超出精确撤销的行数范围，未写入。');
    return {bom,lines,eol,end};
}

// Minimal insert/delete distance in a widening band. Once the distance fits,
// every optimal path fits too. Mark all such paths backwards, counting the
// possible matching diagonals at each LCS rank. A unique diagonal is mandatory.
function anchors(a,b){
    const n=a.length,m=b.length;
    if(!n||!m)return [];
    const cap=Math.min(Math.max(n,m),Math.floor((Math.floor(CELLS/(n+1))-1)/2));
    for(let k=Math.min(cap,Math.max(4,Math.abs(n-m)));k>=Math.abs(n-m);k=Math.min(cap,2*k)){
        const w=2*k+1, d=new Int32Array((n+1)*w).fill(INF);
        for(let i=0;i<=n;i++)for(let j=Math.max(0,i-k);j<=Math.min(m,i+k);j++){
            const z=i*w+j-i+k;
            if(!i||!j){d[z]=i+j;continue;}
            d[z]=a[i-1]===b[j-1]?d[z-w]:1+Math.min(j-i<k?d[z-w+1]:INF,i-j<k?d[z-1]:INF);
        }
        const last=n*w+m-n+k, dist=d[last];
        if(dist<=k||k===Math.max(n,m)){
            const ranks=new Array((n+m-dist)/2);
            d[last]=~dist;
            for(let i=n;i>0;i--)for(let j=Math.min(m,i+k);j>=Math.max(1,i-k);j--){
                const z=i*w+j-i+k;
                if(d[z]>=0)continue;
                const v=~d[z];
                if(j-i<k&&d[z-w+1]===v-1)d[z-w+1]=~(v-1);
                if(i-j<k&&d[z-1]===v-1)d[z-1]=~(v-1);
                if(a[i-1]===b[j-1]&&(d[z-w]===v||d[z-w]===~v)){
                    d[z-w]=~v;
                    const r=(i+j-v)/2-1;
                    ranks[r]=ranks[r]===undefined?[i-1,j-1]:null;
                }
            }
            return ranks;
        }
        if(k===cap)break;
    }
    throw Error('改动跨度超出精确对齐预算，未写入。请手动对照。');
}
function hunks(base,other){
    const edits=[];let start=0,from=0,ambiguous=false;
    const matches=anchors(base,other);
    matches.push([base.length,other.length]);
    for(const pair of matches){
        if(!pair){ambiguous=true;continue;}
        const [end,to]=pair;
        if(start!==end||from!==to)edits.push({start,end,from,lines:other.slice(from,to),ambiguous});
        start=end+1;from=to+1;ambiguous=false;
    }
    return edits;
}
const same=(x,y)=>x.start===y.start&&x.end===y.end&&x.lines.length===y.lines.length&&x.lines.every((v,i)=>v===y.lines[i]);
// A deleted block may have been reintroduced elsewhere (a move). Only compare
// newly introduced runs, not unrelated identical code already present in B.
function checkReintroduced(undo,later){
    const positions=new Map();
    for(const change of later)change.lines.forEach((line,index)=>{
        if(!positions.has(line))positions.set(line,[]);
        positions.get(line).push({change,index});
    });
    let budget=CELLS;
    for(const h of undo){
        if(!h.lines.length||h.start!==h.end)continue;
        for(const {change,index} of positions.get(h.lines[0])??[]){
            if((budget-=h.lines.length)<0)overlap();
            if(same(h,change))continue;
            if(h.lines.every((line,k)=>line===change.lines[index+k]))overlap();
        }
    }
}
function merge(base,undo,later){
    if(undo.some(h=>h.start===h.end))checkReintroduced(undo,later);
    let i=0,j=0,pos=0;
    const out=[];
    while(i<undo.length||j<later.length){
        const a=undo[i],b=later[j];let next;
        if(a?.ambiguous)overlap();
        const identical=a&&b&&same(a,b);
        // An adjacent replacement can already contain (part of) the removed
        // text. Treat an uncertain insertion boundary as a conflict, not a copy.
        if(a&&b&&!identical&&(a.end===b.start||b.end===a.start)&&
            (a.start===a.end||b.start===b.end)&&a.lines.length&&b.lines.length){
            const inserted=new Set(a.lines);
            if(b.lines.some(line=>inserted.has(line)))overlap();
        }
        if(identical){next=b;i++;j++;}
        else if(!b||(a&&a.end<=b.start&&a.start!==b.start)){next=a;i++;}
        else if(!a||(b.end<=a.start&&b.start!==a.start)){next=b;j++;}
        else if(a.start===b.start&&a.start===a.end&&b.end>b.start&&!b.ambiguous){next=a;i++;}
        else if(a.start===b.start&&b.start===b.end&&a.end>a.start&&!b.ambiguous){next=b;j++;}
        else overlap();
        out.push(...base.slice(pos,next.start),...next.lines);pos=next.end;
    }
    out.push(...base.slice(pos));return out;
}
export function undoText(before,after,current){
    const a=parse(before),b=parse(after),c=parse(current);
    if(current.equals(after)||current.equals(before))return before;
    if(a.bom!==b.bom || (a.lines.length>1&&b.lines.length>1&&a.eol!==b.eol))throw Error('该次修改包含编码或行尾格式转换，需手动对照。');
    const back=hunks(b.lines,a.lines),later=hunks(b.lines,c.lines);
    // After a prior successful undo, neighboring edits may have coalesced into
    // a single hunk relative to B. Prove a no-op only for unambiguous replacements:
    // none of the replaced B lines remain, all original A runs still line up in C.
    if(back.length&&a.end===b.end){
        const present=new Set(c.lines);
        if(back.every(h=>!h.ambiguous&&h.start<h.end&&h.lines.length&&b.lines.slice(h.start,h.end).every(line=>!present.has(line)))){
            const stable=new Map(anchors(a.lines,c.lines).filter(Boolean));
            if(back.every(h=>stable.has(h.from)&&h.lines.every((_,i)=>stable.get(h.from+i)===stable.get(h.from)+i)))return current;
        }
    }
    const out=merge(b.lines,back,later);
    const end=a.end===b.end?c.end:a.end;
    if(a.end!==b.end&&later.some(h=>h.end===b.lines.length))overlap();
    return Buffer.from((c.bom?'\uFEFF':'')+out.join(c.eol)+(end&&out.length?c.eol:''));
}
